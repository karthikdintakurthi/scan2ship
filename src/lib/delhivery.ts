import { postCancellation, type CancellationResult } from './carrier-cancellation'
import { shipmentDimensionCm } from './shipment-dimensions'
import { BookingError } from './booking-error'

interface DelhiveryCreateOrderRequest {
  waybill?: string; // Can be empty/null when creating new order
  order: string; // Reference number
  pickup_location: string; // Vendor pickup location
  consignee: {
    name: string; // Customer name
    address: string; // Complete delivery address
    city: string;
    state: string;
    country: string;
    pincode: string;
    phone: string; // Customer mobile number
  };
  payment_mode: string; // "prepaid" or "cod" (lowercase as expected by Delhivery API)
  cod_amount?: number; // Required if payment mode is COD
  package_details: {
    weight: number; // Shipment weight
    length: number; // Shipment length
    breadth: number; // Shipment breadth
    height: number; // Shipment height
    package_value: number; // Package amount
    commodity_value?: number; // Commodity value
    tax_value?: number; // Tax value
    category_of_goods?: string; // Category of goods
  };
  product_description?: string; // Product to be shipped
  return_address?: string; // Return pickup location
  return_pincode?: string; // Return pin
  fragile_shipment?: boolean; // True/false
  seller_details?: {
    name?: string; // Seller name
    address?: string; // Seller address
    gst?: string; // Seller GST
    invoice_number?: string; // Invoice number
  };
  quantity?: number; // Quantity
  reference_number?: string; // Your own order reference
  tracking_id?: string; // Tracking ID
}

interface DelhiveryCreateOrderResponse {
  success: boolean;
  waybill_number: string;
  order_id: string;
  message?: string;
  error?: string;
}

export class DelhiveryService {
  private baseUrl: string;
  private maxRetries: number;

  constructor() {
    this.baseUrl = process.env.DELHIVERY_BASE_URL || 'https://track.delhivery.com'
    this.maxRetries = 3
    
  }

  private async makeRequest(endpoint: string, options: RequestInit, apiKey: string, retryCount = 0): Promise<any> {
    try {
      // Ensure the correct header format for Delhivery API
      const finalHeaders = {
        'Authorization': `Token ${apiKey.trim()}`,
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        ...options.headers,
      };
      
      // Validate API key format
      if (!apiKey || typeof apiKey !== 'string') {
        throw new Error('Invalid API key: API key is required and must be a string');
      }
      
      // Trim the API key and check if it's empty
      const trimmedApiKey = apiKey.trim();
      if (!trimmedApiKey) {
        throw new Error('Invalid API key: API key is empty after trimming');
      }
      
      // Check for invalid characters in API key
      const invalidChars = trimmedApiKey.match(/[^\x20-\x7E]/);
      if (invalidChars) {
        throw new Error(`Invalid API key: Contains invalid characters at position ${invalidChars.index}`);
      }
      
      const fullUrl = `${this.baseUrl}${endpoint}`;
      
      const response = await fetch(fullUrl, {
        ...options,
        headers: finalHeaders,
      });

      if (!response.ok) {
        const errorText = await response.text();

        throw new Error(`HTTP ${response.status}: ${response.statusText} - ${errorText}`);
      }

      const result = await response.json();

      return result;
    } catch (error) {
      console.error('❌ Delhivery API request failed');
      if ((options.method ?? 'GET') === 'GET' && retryCount < this.maxRetries) {
        console.log(`🔄 Retrying Delhivery API request... (${retryCount + 1}/${this.maxRetries})`);
        await new Promise(resolve => setTimeout(resolve, 1000 * (retryCount + 1))); // Exponential backoff
        return this.makeRequest(endpoint, options, apiKey, retryCount + 1);
      }
      throw error;
    }
  }

  async createOrder(orderData: any): Promise<DelhiveryCreateOrderResponse> {
    try {

      // Get API key from pickup location configuration
      const { getDelhiveryApiKey } = await import('./pickup-location-config');
      
      // Extract client ID from order data if available
      const clientId = orderData.clientId;
      if (!clientId) {
        console.warn('⚠️ [DELHIVERY] No client ID provided in order data - API key selection may be incorrect');
      }
      
      const apiKey = await getDelhiveryApiKey(orderData.pickup_location, clientId);
      
      if (!apiKey) {
        throw new BookingError('Configure the Delhivery API key for this pickup location before booking.', 422);
      }
      
      // Helper function to sanitize text fields for JSON and Delhivery API
      const sanitizeText = (text: any): string => {
        if (!text) return '';
        const original = String(text);
        const sanitized = original
          .replace(/[\r\n\t]/g, ' ') // Replace newlines and tabs with spaces
          .replace(/[;]/g, ' ') // Remove semicolons and replace with spaces
          .replace(/[&]/g, 'and') // Replace ampersand with 'and'
          .replace(/[/\\]/g, ' ') // Replace forward slash and backslash with spaces
          .replace(/[<>]/g, '') // Remove angle brackets
          .replace(/['"]/g, '') // Remove quotes
          .replace(/[|]/g, ' ') // Replace pipe with space
          .replace(/[{}[\]]/g, '') // Remove curly braces and square brackets
          .replace(/[`~!@#$%^*()+=]/g, '') // Remove other special characters that might cause issues
          .replace(/\s+/g, ' ') // Replace multiple spaces with single space
          .trim(); // Remove leading/trailing whitespace
        
        return sanitized;
      };

      // Map order data to Delhivery API format - exactly matching the working example
      const shipmentData = {
        name: sanitizeText(orderData.name),
        add: sanitizeText(orderData.address),
        pin: sanitizeText(orderData.pincode),
        city: sanitizeText(orderData.city),
        state: sanitizeText(orderData.state),
        country: sanitizeText(orderData.country) || 'India',
        phone: sanitizeText(orderData.phone || orderData.mobile),
        mobile: sanitizeText(orderData.mobile),
        order: sanitizeText(orderData.reference_number) || `Order-${Date.now()}`,
        payment_mode: orderData.is_cod ? 'COD' : 'Prepaid', // Match the exact format from curl example
        return_pin: sanitizeText(orderData.return_pincode),
        return_city: '',
        return_phone: '',
        return_add: sanitizeText(orderData.return_address?.address || orderData.return_address),
        return_state: '',
        return_country: 'India',
        products_desc: sanitizeText(orderData.product_description),
        hsn_code: sanitizeText(orderData.hsn_code),
        cod_amount: orderData.is_cod ? (orderData.cod_amount?.toString() || '') : '',
        order_date: null, // Match the curl example format
        total_amount: orderData.package_value?.toString() || '',
        seller_add: sanitizeText(orderData.seller_address),
        seller_name: sanitizeText(orderData.reseller_name || orderData.seller_name),
        seller_inv: sanitizeText(orderData.invoice_number),
        seller_phone: sanitizeText(orderData.reseller_mobile),
        quantity: orderData.total_items?.toString() || '',
        waybill: orderData.tracking_id || '', // Empty for new orders
        shipment_length: shipmentDimensionCm(orderData.shipment_length),
        shipment_width: shipmentDimensionCm(orderData.shipment_breadth),
        shipment_height: shipmentDimensionCm(orderData.shipment_height),
        weight: orderData.weight?.toString() || '100', // Weight in grams
        shipping_mode: 'Surface', // Default to Surface
        address_type: '' // Match the curl example format
      };

      // Prepare the JSON data for the request
      const jsonData = {
        shipments: [shipmentData],
        pickup_location: {
          name: orderData.pickup_location || 'VIJAYA8 FRANCHISE' // Use actual pickup location value
        }
      };

      // Validate JSON can be stringified without errors
      let jsonString: string;
      try {
        jsonString = JSON.stringify(jsonData);
      } catch (jsonError) {
        throw new Error(`JSON preparation failed: ${jsonError instanceof Error ? jsonError.message : 'Unknown error'}`);
      }

      // Send data exactly as the working example - as form data with format=json&data={...}
      const requestBody = `format=json&data=${jsonString}`;

      const response = await this.makeRequest('/api/cmu/create.json', {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: requestBody
      }, apiKey);

      // Check if the API call was successful
      const packages = Array.isArray(response?.packages) ? response.packages : [];
      if (response.success === false || response.error === true || packages[0]?.status === 'Fail') {
        let errorMessage = 'Delhivery API returned an error';
        let detailedError = '';
        
        // Try to extract error message from remarks array if available
        if (response.packages && response.packages.length > 0) {
          const packageInfo = response.packages[0];
          if (packageInfo.remarks && Array.isArray(packageInfo.remarks) && packageInfo.remarks.length > 0) {
            detailedError = packageInfo.remarks.join(', ');
            errorMessage = `Delhivery API Error: ${detailedError}`;
          }
          
          // Also check if package status is "Fail"
          if (packageInfo.status === 'Fail') {
            console.log('❌ [DELHIVERY] Package status is Fail');
            if (packageInfo.remarks && Array.isArray(packageInfo.remarks) && packageInfo.remarks.length > 0) {
              detailedError = packageInfo.remarks.join(', ');
              errorMessage = `Delhivery API Error: ${detailedError}`;
            }
          }
        }
        
        // Fallback to rmk field if available
        if (!detailedError && response.rmk) {
          detailedError = response.rmk;
          errorMessage = `Delhivery API Error: ${detailedError}`;
        }
        
        // A contradictory response or duplicate reference can indicate a live shipment.
        if (packages.some((p: { waybill?: string }) => p?.waybill) || /already|duplicate|exists/i.test(errorMessage)) {
          throw new Error('Conflicting booking response');
        }
        if (packages.length === 1 && packages[0]?.status === 'Fail') {
          throw new BookingError(errorMessage, 422);
        }
        throw new Error('Unconfirmed booking response');
      }
      
      // Extract waybill number and order ID from packages array
      let waybillNumber = '';
      let orderId = '';
      if (packages.length === 1) {
        const packageInfo = response.packages[0];
        waybillNumber = packageInfo.waybill || '';
        orderId = packageInfo.refnum || '';
      }
      
      return {
        success: true,
        waybill_number: waybillNumber,
        order_id: orderId,
        message: 'Order created successfully'
      };

    } catch (error) {
      console.error('❌ Failed to create Delhivery order');
      throw error;
    }
  }

  // A missing tracking result never establishes that it is safe to rebook.
  async verifyWaybill(clientId: string, pickup: string, reference: string, awb: string, name: string, pin: string) {
    if (!/^[0-9]{8,24}$/.test(awb) || !/^[a-zA-Z0-9._ -]+$/.test(reference)) return false
    const { getDelhiveryApiKey } = await import('./pickup-location-config')
    const key = await getDelhiveryApiKey(pickup, clientId)
    if (!key) return false
    const params = new URLSearchParams({ waybill: '', ref_ids: reference })
    const response = await fetch(`${this.baseUrl}/api/v1/packages/json/?${params}`, {
      headers: { Authorization: `Token ${key.trim()}`, Accept: 'application/json' },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000)
    })
    if (!response.ok) return false
    const data = await response.json()
    if (data?.success === false || data?.Error || data?.error ||
        !Array.isArray(data?.ShipmentData) || data.ShipmentData.length !== 1) return false
    const shipment = data.ShipmentData[0]?.Shipment
    return shipment?.ReferenceNo === reference && String(shipment.AWB) === awb &&
      shipment.Status?.Status === 'Manifested' && String(shipment.Consignee?.PinCode) === pin &&
      typeof shipment.Consignee?.Name === 'string' && shipment.Consignee.Name.trim().toLowerCase() === name.trim().toLowerCase()
  }

  async getOrderStatus(waybill: string, pickupLocation: string, clientId: string): Promise<any> {
    try {
      // Get API key from pickup location configuration
      const { getDelhiveryApiKey } = await import('./pickup-location-config');
      const apiKey = await getDelhiveryApiKey(pickupLocation, clientId);
      
      if (!apiKey) {
        throw new Error(`No Delhivery API key found for pickup location: ${pickupLocation}`);
      }
      
      const response = await this.makeRequest(`/api/waybill/${waybill}`, {}, apiKey);
      return response;
    } catch (error) {
      console.error('Delhivery Status API Error');
      throw error;
    }
  }

  async validatePincode(pincode: string, pickupLocation?: string, clientId?: string, payment?: 'cod'|'pre_paid'): Promise<{
    success: boolean;
    serviceable: boolean;
    city?: string;
    state?: string;
    country?: string;
    message?: string;
    error?: string;
  }> {
    try {
      // Get API key from pickup location configuration
      if (!pickupLocation) {
        throw new Error('Pickup location is required for pincode validation');
      }
      
      const { getDelhiveryApiKey } = await import('./pickup-location-config');
      const apiKey = await getDelhiveryApiKey(pickupLocation, clientId);
      
      if (!apiKey) {
        throw new Error(`No Delhivery API key found for pickup location: ${pickupLocation}. Please configure it in the client settings.`);
      }
      
      // Use the production Delhivery pincode validation endpoint
      const url = `${this.baseUrl}/c/api/pin-codes/json/?filter_codes=${pincode}`;
      const options = {
        method: 'GET', 
        headers: {
          'Authorization': `Token ${apiKey}`,
          'Content-Type': 'application/json'
        }
      };

      const response = await fetch(url, payment ? {...options, signal:AbortSignal.timeout(10000)} : options);

      if (response.ok) {
        const data = await response.json();
        
        // Check if pincode is serviceable based on Delhivery response
        if (data && data.delivery_codes && Array.isArray(data.delivery_codes) && data.delivery_codes.length > 0) {
          const deliveryCode = data.delivery_codes[0];
          const postalCode = deliveryCode.postal_code;
          if (payment && (postalCode?.[payment] === 'N' || (postalCode?.pin && String(postalCode.pin) !== pincode))) {
            return {success:true,serviceable:false}
          }
          
          return {
            success: true,
            serviceable: true,
            city: postalCode.city || '',
            state: postalCode.inc ? postalCode.inc.split('_').pop()?.replace(/[()]/g, '').replace(/^[A-Z]\s*/, '') || '' : '',
            country: 'India',
            message: 'Pincode is serviceable by Delhivery',
          };
        } else if (data && data.delivery_codes && Array.isArray(data.delivery_codes) && data.delivery_codes.length === 0) {
          // Empty delivery_codes array means pincode not found
          return {
            success: true,
            serviceable: false,
            message: 'Pincode is not serviceable by Delhivery',
          };
        } else {
          return {
            success: true,
            serviceable: false,
            message: 'Pincode is not serviceable by Delhivery',
          };
        }
      } else {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${response.statusText} - ${errorText}`);
      }

    } catch (error) {
      return {
        success: false,
        serviceable: false,
        error: error instanceof Error ? error.message : 'Failed to validate pincode',
      };
    }
  }

  async cancelOrder(waybill: string, pickupLocation: string, clientId: string): Promise<CancellationResult> {
    if (!clientId || !pickupLocation || !waybill) {
      return { success: false, error: 'Missing Delhivery client, pickup or waybill.' }
    }
    const { getDelhiveryApiKey } = await import('./pickup-location-config')
    const key = await getDelhiveryApiKey(pickupLocation, clientId)
    return postCancellation({
      carrier: 'Delhivery', url: this.baseUrl + '/api/p/edit', key: key?.trim(),
      payload: { waybill, cancellation: 'true' },
      confirmed: reply => reply.status === true && reply.success !== false && !reply.error &&
        reply.waybill != null && String(reply.waybill) === waybill
    })
  }
}

export const delhiveryService = new DelhiveryService();
