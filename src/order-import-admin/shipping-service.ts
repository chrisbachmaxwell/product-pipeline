// eBay Fulfillment's shippingStep contains service codes, not display names.
// Only emit known labels. Never pass through arbitrary provider text or infer
// a delivery promise from the amount paid, the carrier or an estimated date.
// https://developer.ebay.com/devzone/xml/docs/reference/ebay/types/ShippingServiceCodeType.html
const services = new Map<string, string>([
  ['fedex2day', 'FedEx 2Day'],
  ['fedex2dayam', 'FedEx 2Day A.M.'],
  ['fedexexpresssaver', 'FedEx Express Saver'],
  ['fedexground', 'FedEx Ground'],
  ['fedexhomedelivery', 'FedEx Home Delivery'],
  ['fedexpriorityovernight', 'FedEx Priority Overnight'],
  ['fedexstandardovernight', 'FedEx Standard Overnight'],
  ['fedexfirstovernight', 'FedEx First Overnight'],
  ['fedexinternationaleconomy', 'FedEx International Economy'],
  ['fedexinternationalpriority', 'FedEx International Priority'],
  ['ups2ndday', 'UPS 2nd Day Air'],
  ['ups2nddayair', 'UPS 2nd Day Air'],
  ['ups2dayair', 'UPS 2nd Day Air'],
  ['ups2dayairam', 'UPS 2nd Day Air A.M.'],
  ['ups2nddayairam', 'UPS 2nd Day Air A.M.'],
  ['ups3rdday', 'UPS 3 Day Select'],
  ['ups3dayselect', 'UPS 3 Day Select'],
  ['upsground', 'UPS Ground'],
  ['upsnextday', 'UPS Next Day Air'],
  ['upsnextdayair', 'UPS Next Day Air'],
  ['upsnextdayairsaver', 'UPS Next Day Air Saver'],
  ['uspsgroundadvantage', 'USPS Ground Advantage'],
  ['uspsground', 'USPS Ground'],
  ['uspsfirstclass', 'USPS First Class'],
  ['uspspriority', 'USPS Priority Mail'],
  ['uspsprioritymail', 'USPS Priority Mail'],
  ['uspsprioritymailinternational', 'USPS Priority Mail International'],
  ['uspsprioritymailflatratebox', 'USPS Priority Mail Flat Rate Box'],
  ['uspsprioritymailflatrateenvelope', 'USPS Priority Mail Flat Rate Envelope'],
  ['uspsprioritymailexpress', 'USPS Priority Mail Express'],
  ['uspsexpressmail', 'USPS Priority Mail Express'],
  ['uspsmedia', 'USPS Media Mail'],
  ['uspspriorityflatratebox', 'USPS Priority Mail Flat Rate Box'],
  ['uspspriorityflatrateenvelope', 'USPS Priority Mail Flat Rate Envelope'],
  ['uspsprioritymailsmallflatratebox', 'USPS Priority Mail Small Flat Rate Box'],
  ['uspsprioritymaillargeflatratebox', 'USPS Priority Mail Large Flat Rate Box'],
  ['uspsprioritymailpaddedflatrateenvelope', 'USPS Priority Mail Padded Flat Rate Envelope'],
  ['standardinternational', 'Standard International Shipping'],
  ['expeditedinternational', 'Expedited International Shipping'],
  ['internationalpriorityshipping', 'International Priority Shipping'],
  ['ebayinternationalshipping', 'International Shipping'],
]);

const speeds = new Map([
  ['economy', 'Economy Shipping'],
  ['standard', 'Standard Shipping'],
  ['expedited', 'Expedited Shipping'],
  ['express', 'Express Shipping'],
  ['overnight', 'Overnight Shipping'],
  ['1day', '1-Day Shipping'],
  ['oneday', '1-Day Shipping'],
  ['2day', '2-Day Shipping'],
  ['twoday', '2-Day Shipping'],
  ['2ndday', '2nd Day Shipping'],
  ['secondday', '2nd Day Shipping'],
]);

function code(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z0-9 ._-]{1,80}$/u.test(value)
    ? value.replace(/[ ._-]/gu, '').toLowerCase() : '';
}

const carriers = new Map([['fedex', 'FedEx'], ['ups', 'UPS'], ['usps', 'USPS']]);

function serviceName(step: { shippingServiceCode?: unknown; shippingCarrierCode?: unknown } | undefined) {
  const service = code(step?.shippingServiceCode);
  if (!service) return null;
  const carrier = code(step?.shippingCarrierCode);
  const name = carriers.get(carrier);
  const direct = services.get(service);
  if (direct) {
    // A conflicting carrier needs a check in Seller Hub.
    if (name && /^(FedEx|UPS|USPS) /u.test(direct) && !direct.startsWith(name + ' ')) return null;
    return direct;
  }
  // Some service codes omit the carrier or just specify a speed.
  const combined = name && services.get(carrier + service);
  if (combined) return combined;
  const speed = speeds.get(service.replace(/^shippingmethod/u, '').replace(/shipping$/u, ''));
  return speed ? (name ? name + ' ' + speed : speed) : null;
}

export function selectedShippingService(instructions: readonly {
  shippingStep?: { shippingServiceCode?: unknown; shippingCarrierCode?: unknown };
}[]): string | null {
  // eBay currently supplies one instruction. Never label a combined charge
  // with one package's service when different packages disagree.
  const label = serviceName(instructions[0]?.shippingStep);
  return label && instructions.every(item => serviceName(item?.shippingStep) === label)
    ? label : null;
}
