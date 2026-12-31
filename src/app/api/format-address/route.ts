import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { CreditService } from '@/lib/credit-service'
import { customerName } from '@/lib/customer-name'
import { AnalyticsService } from '@/lib/analytics-service'
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware';
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware';
import { 
  callOpenAIWithRetry, 
  extractJSONFromResponse, 
  cleanOpenAIResponse, 
  getEnhancedPrompt,
  OpenAIError 
} from '@/lib/openai-utils';

// Authentication handled by centralized middleware

export async function POST(request: NextRequest) {
  try {
    // Apply security middleware
    const securityResponse = await applySecurityMiddleware(
      request,
      new NextResponse(),
      { rateLimit: 'api', cors: true, securityHeaders: true }
    );
    
    if (securityResponse) {
      securityHeaders(securityResponse);
      return securityResponse;
    }

    // Authorize user
    const authResult = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER,
      requiredPermissions: [PermissionLevel.WRITE],
      requireActiveUser: true,
      requireActiveClient: true
    });

    if (authResult.response) {
      securityHeaders(authResult.response);
      return authResult.response;
    }

    const auth = { user: authResult.user!, client: authResult.user!.client };

    const { client, user } = auth;
    const { addressText } = await request.json()
    
    if (!addressText) {
      return NextResponse.json({ error: 'Address text is required' }, { status: 400 })
    }

    // Check if client has sufficient credits for text processing
    const textProcessingCreditCost = CreditService.getCreditCost('TEXT_PROCESSING');
    const hasSufficientCredits = await CreditService.hasSufficientCredits(client.id, textProcessingCreditCost);

    if (!hasSufficientCredits) {
      return NextResponse.json({
        error: 'Insufficient credits',
        details: `Text processing requires ${textProcessingCreditCost} credits. Please contact your administrator to add more credits.`
      }, { status: 402 });
    }

    // Check if OpenAI API key is configured
    const openaiApiKey = process.env.OPENAI_API_KEY
    if (!openaiApiKey) {
      return NextResponse.json({ error: 'OpenAI API key not configured' }, { status: 500 })
    }

    const basePrompt = `Please format the following Indian address and extract the required information. Return ONLY a valid JSON object with the exact structure specified:

Address text: "${addressText}"

Expected JSON response format:
{
  "customer_name": "First and Last name (properly formatted with proper case)",
  "mobile_number": "remove any international formats and give just 10 digit mobile number",
  "pincode": "6 digit pincode entered",
  "city": "City name",
  "state": "State name", 
  "country": "fetch it, default to India",
  "address": "rest of the address without name, city, state, country, pincode in it",
  "tracking_number": "Barcode number if present, or printed number below barcode",
  "reseller_name": "Secondary name if present (from reseller, from, contact person, etc.)",
  "reseller_mobile": "Secondary mobile number if present (from reseller, from, contact person, etc.)"
}

Rules:
1. CAREFULLY ANALYZE the entire address text to find the person's name - it may be mentioned anywhere in the text
2. Look for names in various formats: "Name:", "Contact:", "Customer:", "To:", "Attn:", or standalone names
3. IMPORTANT: If the address starts with a name (like "G.subrahmanyam" or "John Doe"), extract that as the customer name
4. Handle names with initials (like "G.subrahmanyam" → "G. Subrahmanyam")
5. Format the customer name properly with proper case (e.g., "John Doe" not "john doe" or "JOHN DOE")
6. If the recipient's name is missing or unclear, return an empty string for customer_name. Never invent a name or substitute the reseller.
7. MOBILE NUMBER EXTRACTION: Look for ALL mobile numbers in the address
8. If there are multiple mobile numbers mentioned, use the first one as "mobile_number"
9. Remove any +91, 91, or other country codes, keep only 10 digits
10. RESELLER DETECTION: Look for secondary names and mobile numbers with labels like "From:", "Reseller:", "Contact Person:", "Agent:", "Dealer:", etc.
11. CRITICAL: When you see "From:" followed by a name and mobile number on separate lines, extract that as reseller information
12. If a secondary name is found, put it in reseller_name field
13. If a secondary mobile number is found, put it in reseller_mobile field
14. IMPORTANT: If no reseller name is found, set reseller_name to empty string "" (not "no name")
15. IMPORTANT: If no reseller mobile is found, set reseller_mobile to empty string "" (not "no number")
16. Extract 6-digit pincode
17. Extract city name
18. Extract state name
19. Set country to "India" if not specified
20. Address field should contain only the street address, building, area, etc. without the extracted fields
21. TRACKING NUMBER EXTRACTION: Look for barcode numbers or tracking numbers in the text
22. If barcode number is present, extract it
23. If no tracking number found, set to null
24. SPECIAL CHARACTER CLEANUP: Remove or replace problematic special characters from all fields:
    - Remove semicolons (;) and replace with spaces
    - Remove newlines (\\n) and replace with spaces
    - Remove tabs (\\t) and replace with spaces
    - Remove carriage returns (\\r) and replace with spaces
    - Replace multiple consecutive spaces with single space
    - Remove any other non-standard characters that could cause API issues
    - Keep commas (,) as they are important for address formatting
    - Keep periods (.) as they are important for names and addresses
25. Return ONLY the JSON object, no additional text or explanation

Examples of name extraction:
- "G.subrahmanyam, plot no 92, flat no.202..." → customer_name: "G. Subrahmanyam"
- "John Doe, 123 Main St, Mumbai" → customer_name: "John Doe"
- "Address: 123 Main St, Jane Smith, Mumbai" → customer_name: "Jane Smith"
- "Contact: Robert Johnson, 456 Park Ave" → customer_name: "Robert Johnson"  
- "To: Mr. Mary Wilson" → customer_name: "Mary Wilson"
- "Customer: Alice Brown" → customer_name: "Alice Brown"
- "A.B. Kumar, 789 Oak St, Delhi" → customer_name: "A.B. Kumar"

Examples of mobile number extraction:
- "Mobile: 9876543210" → mobile_number: "9876543210"
- "Contact: 9876543210, Alt: 8765432109" → mobile_number: "9876543210"
- "Phone: 9876543210, Mobile: 8765432109" → mobile_number: "9876543210"
- "9876543210, 8765432109" → mobile_number: "9876543210"

Examples of reseller detection:
- "From: ABC Store, Contact: 9876543210" → reseller_name: "ABC Store", reseller_mobile: "9876543210"
- "Reseller: XYZ Agency, Mobile: 8765432109" → reseller_name: "XYZ Agency", reseller_mobile: "8765432109"
- "Agent: John Dealer, Phone: 7654321098" → reseller_name: "John Dealer", reseller_mobile: "7654321098"
- "Dealer: Mary Agent, Contact: 6543210987" → reseller_name: "Mary Agent", reseller_mobile: "6543210987"
- "From: kavitha\n6281182320" → reseller_name: "kavitha", reseller_mobile: "6281182320"
- "From: John\n9876543210" → reseller_name: "John", reseller_mobile: "9876543210"
- "No reseller information found" → reseller_name: "", reseller_mobile: ""
- "Only customer info present" → reseller_name: "", reseller_mobile: ""

Examples of tracking number extraction:
- "Package with barcode 123456789012345" → tracking_number: "123456789012345"
- "Tracking: ABC123456789" → tracking_number: "ABC123456789"
- "No barcode mentioned" → tracking_number: null

Examples of special character cleanup:
- "John Doe; 123 Main St\nApt 4B\tCity" → address: "John Doe 123 Main St Apt 4B City"
- "Building A; Floor 2; Room 205" → address: "Building A Floor 2 Room 205"
- "G.subrahmanyam, plot no 92; flat no.202" → address: "G.subrahmanyam, plot no 92 flat no.202"
- "Surabhi Building, 80 fert main Road NGEF layout stage 2Nagarabhavi, Land Mark; Manjunatha Interiors" → address: "Surabhi Building, 80 fert main Road NGEF layout stage 2Nagarabhavi, Land Mark Manjunatha Interiors"`

    // Use enhanced prompt with special character handling
    const prompt = getEnhancedPrompt(basePrompt);

    const requestBody = {
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'user',
          content: prompt
        }
      ],
      temperature: 0.1,
      max_tokens: 500
    };

    console.log('🤖 [API_FORMAT_ADDRESS] Calling OpenAI API with enhanced error handling...');

    let parsedAddress: any;
    try {
      const data = await callOpenAIWithRetry(openaiApiKey, requestBody);
      const content = data.choices[0]?.message?.content;

      console.log('🔍 [API_FORMAT_ADDRESS] OpenAI API Response:');
      console.log('💬 Content:', content);
      console.log('📊 Usage:', data.usage);

      if (!content) {
        throw new Error('No content received from OpenAI');
      }

      // Clean and extract JSON from the response
      const cleanedContent = cleanOpenAIResponse(content);
      parsedAddress = extractJSONFromResponse(cleanedContent);
      
      console.log('✅ [API_FORMAT_ADDRESS] Successfully parsed address data');
      console.log('📊 Parsed Address Data:', JSON.stringify(parsedAddress, null, 2))
    } catch (openaiError) {
      if (openaiError instanceof OpenAIError) {
        console.error('❌ [API_FORMAT_ADDRESS] OpenAI API Error:', {
          message: openaiError.message,
          statusCode: openaiError.statusCode,
          errorType: openaiError.errorType,
          errorCode: openaiError.errorCode,
          retryable: openaiError.retryable
        });
        
        // Return more descriptive error messages
        return NextResponse.json(
          { 
            error: openaiError.message,
            errorType: openaiError.errorType,
            retryable: openaiError.retryable,
            statusCode: openaiError.statusCode
          },
          { status: openaiError.statusCode >= 500 ? 500 : 400 }
        );
      } else {
        console.error('❌ [API_FORMAT_ADDRESS] Unexpected error:', openaiError);
        return NextResponse.json(
          { error: `Failed to process address: ${openaiError instanceof Error ? openaiError.message : 'Unknown error'}` },
          { status: 500 }
        );
      }
    }

    // Validate the parsed data
    // Keep the other details available for manual completion in Create Order.
    parsedAddress.customer_name = customerName(parsedAddress.customer_name)
    const requiredFields = ['mobile_number', 'pincode', 'city', 'state', 'country', 'address']
    for (const field of requiredFields) {
      if (!parsedAddress[field]) {
        return NextResponse.json({ 
          error: `Missing required field: ${field}`,
          receivedData: parsedAddress 
        }, { status: 400 })
      }
    }
    
    // Set default values for optional fields if not present
    if (!parsedAddress.tracking_number) {
      parsedAddress.tracking_number = null
    }
    if (!parsedAddress.reseller_name) {
      parsedAddress.reseller_name = null
    }
    if (!parsedAddress.reseller_mobile) {
      parsedAddress.reseller_mobile = null
    }

    console.log('🎉 Final Response Sent to Client:', JSON.stringify(parsedAddress, null, 2))
    
    // Deduct credits for successful text processing
    try {
      await CreditService.deductTextProcessingCredits(client.id, user.id);
      console.log('💳 [API_FORMAT_ADDRESS] Credits deducted for text processing: 1 credit');
    } catch (creditError) {
      console.error('❌ [API_FORMAT_ADDRESS] Failed to deduct credits for text processing:', creditError);
    }

    // Track analytics event
    try {
      await AnalyticsService.trackEvent({
        eventType: 'openai_address',
        clientId: client.id,
        userId: user.id,
        eventData: {
          textLength: addressText.length,
          success: true
        }
      });
      console.log('📊 [API_FORMAT_ADDRESS] Analytics tracked for address processing');
    } catch (analyticsError) {
      console.error('❌ [API_FORMAT_ADDRESS] Failed to track analytics:', analyticsError);
    }
    
    return NextResponse.json({ 
      success: true, 
      formattedAddress: parsedAddress 
    })

  } catch (error) {
    console.error('❌ [API_FORMAT_ADDRESS] Error formatting address:', error);
    
    if (error instanceof OpenAIError) {
      return NextResponse.json({ 
        error: error.message,
        errorType: error.errorType,
        retryable: error.retryable,
        statusCode: error.statusCode
      }, { status: error.statusCode >= 500 ? 500 : 400 });
    }
    
    return NextResponse.json({ 
      error: 'Failed to format address',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}
