/**
 * Reviewed facts about the model, never promises about a particular used unit.
 * First source is the manufacturer's specification or product page. Supplemental
 * store pages identify US retail codes. UPCs for the RX0 II, RX10 IV, ILCE-7M4K,
 * Z 6II and EF 70-200 II were cross-checked against the merchant's Shopify records.
 * These are citations, never network requests during listing preparation.
 */
export type PhotoModel = Readonly<{
  id: string;
  brand: string;
  kind: 'body' | 'kit' | 'compact' | 'lens' | 'accessory';
  categoryIds: readonly string[];
  mpns: readonly string[];
  upcs: readonly string[];
  aliases: readonly string[];
  mount?: string;
  sources: readonly string[];
  aspects: Readonly<Record<string, readonly string[]>>;
}>;

const store = (slug: string) => 'https://www.pictureline.com/products/' + slug;
const sony = (code: string) => 'https://www.sony.jp/ichigan/products/' + code + '/';
const cyber = (code: string) => 'https://www.sony.jp/cyber-shot/products/' + code + '/';
const canon = (slug: string) => 'https://www.usa.canon.com/shop/p/' + slug;
const support = (slug: string) => 'https://www.usa.canon.com/support/p/' + slug;
const sigma = 'https://www.sigma-global.com/en/lenses/c021_28_70_28/';
const battery = { 'Battery Type': ['Lithium-Ion'] };
const video = ['Wi-Fi', '4K Video Recording'];
const zoomCamera = ['Auto Focus', 'Image Stabilization', 'Built-in Flash', 'Face Detection'];
const bx1 = store('sony-np-bx1-battery-f-rx100-m3-m4-rx1r-ii');
const fz100 = store('sony-np-fz100-lithium-ion-rechargeable-2280mah-battery-a9');
const fw50 = store('sony-rx1r-iii-mirrorless-camera');

// Only these exact US variants have corroborated /B part numbers. Color
// comes from Sony's product images, never from interpreting a suffix alone.
const usBlack = new Set(['RX100M4', 'RX100M5', 'RX100M5A', 'RX100M6', 'RX100M7', 'RX0M2', 'RX1RM3']);

// The V and VA share an optical design. The M5A is a different product
// and must never inherit the M5 barcode. No zoom ratio is inferred from a
// focal-length range, and resolution uses effective still-image pixels.
function compact(code: string, aliases: string[], upcs: string[], resolution: string, aperture: string,
  features: string[], zoom?: string, slug?: string): PhotoModel {
  const black = usBlack.has(code) || code === 'RX10M4';
  const batterySource = code.startsWith('RX100') ? bx1
    : code === 'RX0M2' ? store('sony-np-bj1-battery-for-rx0-rx0-ii') : fw50;
  const mpn = 'DSC-' + code;
  const sources = [cyber(mpn) + 'spec.html', batterySource];
  if (black) {
    sources.push(code === 'RX1RM3'
      ? 'https://sony.scene7.com/is/image/sonyglobalsolutions/DSC-RX1RM3_product_01?$S7Product$'
      : 'https://www.sony.jp/products/picture/' + mpn + '.jpg');
  }
  if (slug && store(slug) !== batterySource) sources.push(store(slug));
  if (code === 'RX100M5A') {
    sources.push('https://www.bhphotovideo.com/c/replacement_for/1421536-REG/sony_dsc_rx100m5a_dsc_rx100_va_digital_camera.html');
  }
  return {
    id: mpn.toLowerCase(), brand: 'Sony', kind: 'compact', categoryIds: ['31388'],
    mpns: [mpn, ...(usBlack.has(code) ? ['DSC' + code + '/B'] : [])], aliases, upcs,
    sources,
    aspects: {
      Model: ['Sony Cyber-shot DSC-' + aliases[0]], Series: ['Sony Cyber-shot'],
      Type: [code === 'RX10M4' ? 'Bridge' : 'Compact'], ...battery,
      'Maximum Resolution': [resolution + ' MP'], 'Screen Size': [code === 'RX0M2' ? '1.5 in' : '3 in'],
      'Maximum Aperture': ['f/' + aperture], Features: features,
      Connectivity: code === 'RX1RM3' ? ['USB-C', 'Micro HDMI', 'Bluetooth'] : ['Micro USB', 'Micro HDMI'],
      ...(zoom ? { 'Optical Zoom': [zoom + 'x'] } : {}), ...(black ? { Color: ['Black'] } : {}),
    },
  };
}

// Sony lists ILCE-7M4K with SEL2870 (OSS), and ILCE-7M4M with SEL28702
// (OSS II). Neither retail identity proves a lens accompanies a used unit.
function alpha(code: string, kind: 'body' | 'kit', aliases: string[], upcs: string[], slug?: string): PhotoModel {
  return {
    id: code.toLowerCase(), brand: 'Sony', kind, categoryIds: ['31388'],
    mpns: [code, code + '/B'], upcs, aliases, mount: 'Sony E',
    sources: [
      sony('ILCE-7M4') + 'spec.html', sony('ILCE-7M4'), 'https://www.sony.jp/products/picture/ILCE-7M4.jpg', fz100,
      ...(slug ? [store(slug)] : []),
    ],
    aspects: {
      Model: ['Sony Alpha a7 IV'], Series: ['Sony Alpha'], Color: ['Black'], Type: ['Mirrorless Interchangeable Lens'],
      'Maximum Resolution': ['33 MP'], 'Screen Size': ['3 in'], ...battery,
      Connectivity: ['USB-C', 'HDMI', 'Bluetooth'],
      Features: ['Auto Focus', 'Image Stabilization', 'Touch Screen', ...video],
    },
  };
}

function lens(brand: string, mpn: string, upcs: string[], mount: string, aliases: string[],
  focal: string, aperture: string, filter: string, sources: string[]): PhotoModel {
  return {
    id: brand.toLowerCase() + '-' + mpn.toLowerCase(), brand, kind: 'lens', categoryIds: ['3323'],
    mpns: [mpn], upcs, aliases, mount, sources,
    aspects: {
      Model: [aliases[0]], Mount: [mount], 'Focal Length': [focal + 'mm'],
      'Maximum Aperture': ['f/' + aperture], 'Compatible Filter Size': [filter + ' mm'],
      Type: [focal.includes('-') ? 'Zoom' : 'Standard'], 'Focus Type': ['Auto & Manual'],
    },
  };
}

function pack(brand: string, model: string, code: string, upc: string, capacity: string,
  voltage: string, sources: string[]): PhotoModel {
  return {
    id: model.toLowerCase(), brand, kind: 'accessory', categoryIds: ['43440'],
    mpns: [model, ...(code ? [code] : [])], upcs: [upc], aliases: [model], sources,
    aspects: {
      Model: [model], Type: ['Battery'], 'Compatible Brand': ['For ' + brand],
      Chemistry: ['Li-Ion'], 'Chemical Composition': ['Li-Ion'],
      Capacity: [capacity + ' mAh'], Voltage: [voltage + ' V'],
    },
  };
}

export const PHOTO_MODELS: readonly PhotoModel[] = [
  compact('RX100', ['RX100'], [], '20.2', '1.8', zoomCamera, '3.6'),
  compact('RX100M2', ['RX100 II', 'RX100 M2', 'RX100 Mark II'], [], '20.2', '1.8', [...zoomCamera, 'Wi-Fi'], '3.6'),
  compact('RX100M3', ['RX100 III', 'RX100 M3', 'RX100 Mark III'], [], '20.1', '1.8', [...zoomCamera, 'Wi-Fi'], '2.9'),
  compact('RX100M4', ['RX100 IV', 'RX100 M4', 'RX100 Mark IV'], ['027242892798'], '20.1', '1.8',
    [...zoomCamera, ...video], '2.9', 'sony-cybershot-dsc-rx100-iv-digital-camera'),
  compact('RX100M5', ['RX100 V', 'RX100 M5', 'RX100 Mark V'], ['027242903371'], '20.1', '1.8',
    [...zoomCamera, ...video], '2.9', 'sony-cyber-shot-dsc-rx100-v-digital-camera'),
  compact('RX100M5A', ['RX100 VA', 'RX100 M5A', 'RX100 Mark VA'], [], '20.1', '1.8',
    [...zoomCamera, ...video], '2.9'),
  compact('RX100M6', ['RX100 VI', 'RX100 M6', 'RX100 Mark VI'], ['027242912427'], '20.1', '2.8',
    [...zoomCamera, ...video, 'Touch Screen'], '8', 'sony-cyber-shot-dsc-rx100-vi-digital-camera'),
  compact('RX100M7', ['RX100 VII', 'RX100 M7', 'RX100 Mark VII'], ['027242918511'], '20.1', '2.8',
    [...zoomCamera, ...video, 'Touch Screen'], '8', 'sony-cyber-shot-dsc-rx100-vii-digital-camera'),
  compact('RX0M2', ['RX0 II', 'RX0 M2', 'RX0 Mark II'], ['027242917910'], '15.3', '4',
    ['Auto Focus', 'Face Detection', ...video]),
  compact('RX10M4', ['RX10 IV', 'RX10 M4', 'RX10 Mark IV'], ['027242909595'], '20.1', '2.4',
    [...zoomCamera, ...video], '25'),
  compact('RX1RM3', ['RX1R III', 'RX1R M3', 'RX1R Mark III'], ['027242933675'], '61', '2',
    ['Auto Focus', 'Touch Screen', ...video], undefined, 'sony-rx1r-iii-mirrorless-camera'),

  alpha('ILCE-7M4', 'body', ['a7 IV', 'Alpha 7 IV', 'α7 IV'], ['027242923577'], 'sony-alpha-a7-iv-digital-camera-body'),
  alpha('ILCE-7M4K', 'kit', [
    'a7 IV 28-70mm OSS Kit', 'a7 IV with FE 28-70mm f3.5-5.6 OSS Lens Kit',
    'a7 IV w/ FE 28-70mm f3.5-5.6 OSS Lens Kit', 'a7 IV with 28-70mm Lens Kit',
  ], ['027242923584']),
  alpha('ILCE-7M4M', 'kit', [
    'a7 IV 28-70mm OSS II Kit', 'a7 IV with FE 28-70mm f3.5-5.6 OSS II Lens Kit',
    'a7 IV w/ FE 28-70mm f3.5-5.6 OSS II Lens Kit', 'a7 IV with FE 28-70mm OSS II Lens Kit',
  ], ['027242934634'], 'sony-alpha-a7-iv-with-fe-28-70mm-f3-5-5-6-oss-ii-lens-kit'),
  {
    id: 'nikon-z6ii', brand: 'Nikon', kind: 'body', categoryIds: ['31388'], mount: 'Nikon Z',
    aliases: ['Z 6II', 'Z6 II'], mpns: ['1659'], upcs: ['018208016594'],
    sources: ['https://www.nikonusa.com/p/z-6ii/1659/overview'],
    aspects: {
      Model: ['Nikon Z 6II'], Series: ['Nikon Z'], Type: ['Mirrorless Interchangeable Lens'],
      'Maximum Resolution': ['24.5 MP'], 'Screen Size': ['3.2 in'], ...battery,
      Connectivity: ['USB-C', 'Mini HDMI', 'Bluetooth'],
      Features: ['Auto Focus', 'Image Stabilization', 'Touch Screen', ...video],
    },
  },
  {
    id: 'canon-eos-r5', brand: 'Canon', kind: 'body', categoryIds: ['31388'], mount: 'Canon RF',
    aliases: ['EOS R5'], mpns: ['4147C002'], upcs: ['013803325812'],
    sources: [canon('eos-r5'), support('eos-r5'),
      'https://www.bhphotovideo.com/c/replacement_for/1573782-REG/canon_lp_e6nh_lithium_ion_battery.html'],
    aspects: {
      Model: ['Canon EOS R5'], Series: ['Canon EOS'], Type: ['Mirrorless Interchangeable Lens'],
      'Maximum Resolution': ['45 MP'], 'Screen Size': ['3.15 in'], ...battery,
      Connectivity: ['USB-C', 'Micro HDMI', 'Bluetooth'],
      Features: ['Auto Focus', 'Image Stabilization', 'Touch Screen', 'Wi-Fi', '8K Video Recording'],
    },
  },
  lens('Canon', '8014A002', [], 'Canon EF', ['EF 24-70mm f/2.8L USM'], '24-70', '2.8', '77', [
    support('ef-24-70mm-f-2-8l-usm'), 'https://gdlp01.c-wss.com/gds/2/0300003582/01/ef24-70f28lusm-en.pdf',
    'https://www.bhphotovideo.com/c/replacement_for/264304-USA/Canon_8014A002_Zoom_Wide_Angle_Telephoto_EF.html',
  ]),
  lens('Canon', '5175B002', ['013803134162'], 'Canon EF', ['EF 24-70mm f/2.8L II USM'], '24-70', '2.8', '82',
    [support('ef-24-70mm-f-2-8l-ii-usm'), canon('ef-24-70mm-f-2-8l-ii-usm'),
      'https://gdlp01.c-wss.com/gds/8/0300007878/03/ef24-70f28l-ii-usm-im3-eng.pdf']),
  lens('Canon', '2751B002', ['013803092776'], 'Canon EF', ['EF 70-200mm f/2.8L IS II USM'], '70-200', '2.8', '77', [
    support('ef-70-200mm-f-2-8l-is-ii-usm'),
    'https://www.bhphotovideo.com/c/replacement_for/680103-USA/Canon_2751B002_EF_70_200mm_f_2_8L_IS.html',
  ]),
  lens('Canon', '3044C002', ['013803306019'], 'Canon EF', ['EF 70-200mm f/2.8L IS III USM'], '70-200', '2.8', '77',
    [support('ef-70-200mm-f-2-8l-is-iii-usm'), canon('ef-70-200mm-f-2-8l-is-iii-usm')]),
  // Canon USA identifies the original EF f/4L IS and RF f/2.8L IS by
  // product ID. Both UPCs were checked against the exact Shopify variants.
  // EF IS II and RF Z are separate editions with different part numbers.
  lens('Canon', '1258B002', ['013803064568'], 'Canon EF', ['EF 70-200mm f/4L IS USM'], '70-200', '4', '67', [
    support('ef-70-200mm-f-4l-is-usm'),
    'https://www.canon-europe.com/lenses/ef-70-200mm-f-4l-is-usm-lens/',
  ]),
  lens('Canon', '3792C002', ['013803325164'], 'Canon RF', ['RF 70-200mm f/2.8L IS USM'], '70-200', '2.8', '77', [
    support('rf70-200mm-f2-8-l-is-usm'), canon('rf70-200mm-f2-8-l-is-usm'),
    'https://gdlp01.c-wss.com/gds/8/0300037218/02/rf70-200-f28lisusm-im2-eng.pdf',
  ]),
  lens('Canon', '0570C002', ['013803256871'], 'Canon EF', ['EF 50mm f/1.8 STM'], '50', '1.8', '49', [
    support('ef-50mm-f-1-8-stm'),
    'https://www.bhphotovideo.com/c/product/1143786-REG/canon_0570c002_ef_50mm_f_1_8_stm.html',
  ]),
  lens('Canon', '4515C002', ['013803338744'], 'Canon RF', ['RF 50mm f/1.8 STM'], '50', '1.8', '43',
    [support('rf50mm-f1-8-stm'), canon('rf50mm-f1-8-stm'),
      'https://gdlp01.c-wss.com/gds/2/0300040302/01/rf50f18stm-im-en.pdf']),
  lens('Canon', '6535C002', ['013803375718'], 'Canon RF', ['RF 28-70mm f/2.8 IS STM'], '28-70', '2.8', '67',
    [support('rf28-70mm-f2-8-is-stm'), canon('rf28-70mm-f2-8-is-stm')]),
  lens('Sony', 'SEL1655G', ['027242916081'], 'Sony E', ['E 16-55mm f/2.8 G', 'E-Mount 16-55mm f/2.8 G'],
    '16-55', '2.8', '67', [sony('SEL1655G') + 'spec.html', store('sony-e-mount-16-55mm-f-2-8-g-lens')]),
  lens('Sony', 'SEL2470GM', ['027242895065'], 'Sony E', ['FE 24-70mm f/2.8 GM'], '24-70', '2.8', '82',
    [sony('SEL2470GM') + 'spec.html', sony('SEL2470GM'), store('sony-24-70mm-f2-8-fe-gm-e-mount-full-frame-lens')]),
  lens('Sony', 'SEL2470GM2', ['027242923775'], 'Sony E', ['FE 24-70mm f/2.8 GM II', 'FE 24-70 f/2.8 GM II'], '24-70', '2.8', '82',
    [sony('SEL2470GM2') + 'spec.html', store('sony-fe-24-70mm-f2-8-gm-ii-lens')]),
  // Sigma identifies the original Nikon F version by barcode 00-85126-30055-5.
  // 302972 is the store's part key. DX on its own is only a sensor format.
  {
    id: 'sigma-30-ex-dc-nikon-f', brand: 'Sigma', kind: 'lens', categoryIds: ['3323'],
    mpns: ['302972'], upcs: ['085126300555'], mount: 'Nikon F',
    aliases: ['30mm f/1.4 EX DC HSM for Nikon', '30mm f/1.4 DC HSM Lens for Nikon DX'],
    sources: ['https://www.sigma-global.com/en/lenses/30_14/', 'https://www.sigma-global.com/en/lenses/a013_30_14/'],
    aspects: {
      Type: ['Standard'], 'Focal Length': ['30mm'], 'Maximum Aperture': ['f/1.4'], 'Focus Type': ['Auto'],
    },
  },
  // Sigma's original product barcodes and the retailer's later US UPCs
  // identify the same two mount-specific product numbers.
  lens('Sigma', '592965', ['085126592653', '198983592657'], 'Sony E',
    ['28-70mm f/2.8 DG DN Contemporary for Sony FE', '28-70mm f/2.8 DG DN Contemporary Lens for Sony FE',
      '28-70 DG DN Contemporary Sony FE', '28-70mm f/2.8 DG DN Contemporary Sony E',
      '28-70mm f/2.8 DG DN Contemporary Sony FE'], '28-70', '2.8', '67',
    [sigma, store('sigma-28-70mm-f-2-8-dg-dn-contemporary-lens-for-sony-fe')]),
  lens('Sigma', '592969', ['085126592691', '198983592695'], 'Leica L',
    ['28-70mm f/2.8 DG DN Contemporary for L-Mount',
      '28-70mm f/2.8 DG DN Contemporary Lens for Leica / Panasonic L-Mount',
      '28-70 DG DN Contemporary L-Mount', '28-70mm f/2.8 DG DN Contemporary L-Mount'], '28-70', '2.8', '67',
    [sigma, store('sigma-28-70mm-f-2-8-dg-dn-contemporary-lens-for-leica-panasonic-l-mount')]),

  pack('Sony', 'NP-FZ100', '', '027242907508', '2280', '7.2',
    [sony('NP-FZ100'), fz100]),
  pack('Sony', 'NP-BX1', 'NPBX1/M8', '027242862692', '1240', '3.6',
    [cyber('NP-BX1'), bx1]),
  pack('Canon', 'LP-E6NH', '4132C002', '013803325768', '2130', '7.2', [
    canon('battery-pack-lp-e6nh'),
    'https://www.bhphotovideo.com/c/replacement_for/1573782-REG/canon_lp_e6nh_lithium_ion_battery.html',
  ]),
];
