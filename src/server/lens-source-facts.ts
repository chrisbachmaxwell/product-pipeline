import { deriveLensAspects } from './camera-aspect-derivation.js';
import type { PhotoInput } from './photo-specifics.js';

// Capture *all* mounts before choosing one. A title that lists two versions
// of a lens is not evidence of which version is on the shelf.
const mounts: [RegExp, string][] = [
  [/\b(?:sony (?:e|fe)\b|e[- ]mount\b|fe\s*\d)/i, 'Sony E'],
  [/\b(?:leica l\b|l[- ]mount\b)/i, 'Leica L'],
  [/\bleica m\b/i, 'Leica M'],
  [/\brf(?![- ]?s\b)\b/i, 'Canon RF'],
  [/\brf[- ]?s\b/i, 'Canon RF-S'],
  [/\bef(?![- ]?[sm]\b)\b/i, 'Canon EF'],
  [/\bef[- ]?s\b/i, 'Canon EF-S'],
  [/\bef[- ]?m\b/i, 'Canon EF-M'],
  [/\b(?:canon fd|fd[- ]mount)\b/i, 'Canon FD'],
  [/\b(?:nikon z|nikkor z|z[- ]mount)\b/i, 'Nikon Z'],
  [/\b(?:nikon f|f[- ]mount)\b/i, 'Nikon F'],
  [/\b(?:fuji(?:film)? (?:x|xf|xc)\b|x[- ]mount\b|xf\s*\d)/i, 'Fujifilm X'],
  [/\b(?:fuji(?:film)? gf\b|gf\s*\d)/i, 'Fujifilm G'],
  [/\b(?:micro four thirds|mft|m4\/3)\b/i, 'Micro Four Thirds'],
  [/\bpentax k\b/i, 'Pentax K'],
  [/\bmamiya m?645\b/i, 'Mamiya 645'],
];

export function lensMounts(text: string): string[] {
  const names = mounts.filter(([pattern]) => pattern.test(text)).map(([, name]) => name);
  if (/\b(?:nikon|nikkor)\b/i.test(text) && /\baf-[sdp]\b/i.test(text)) names.push('Nikon F');
  return [...new Set(names)];
}

const normalize = (s: string) => s.replace(/[–—‑−]|&(?:ndash|mdash|#8211|#8212);/gi, '-').replace(/\s+/g, ' ').trim();

// Read a tightly scoped specification list. The store's Condition template
// can say "Zoom works correctly" even for a prime. Ignore that text, box
// contents, recommendations, compatibility notes and marketing paragraphs.
export function featureRows(rows: readonly string[], heading = /^(?:key features|specifications):?$/i) {
  const start = rows.findIndex(row => heading.test(row));
  if (start < 0) return [];
  const features: string[] = [];
  for (const row of rows.slice(start + 1, start + 41)) {
    if (row === '/End list/' || /^(?:product overview|includes|condition|compatibility|accessories)\b/i.test(row)) break;
    const fact = normalize(row);
    if (fact.length <= 120 && !/\b(?:no|not|without|optional|compatible|adapter|requires|except|only with|unavailable|unsupported|disabled)\b/i.test(fact)) {
      features.push(fact);
    }
  }
  return features;
}

const manual = /\b(?:manual[- ]focus|MF)\b/i;
const auto = /\b(?:auto(?:matic)?[- ]?focus|AF|HSM|USM|STM|SWM|AFS|PZD|SSM)\b/i;

function maximumAperture(row: string): string | undefined {
  const stop = /^(?:max(?:imum)? aperture:?\s*f\/?(\d{1,2}(?:\.\d{1,2})?)\b|(?:constant )?f\/?(\d{1,2}(?:\.\d{1,2})?)\b(?:-\d+(?:\.\d+)?)?\s+max(?:imum)? aperture\b)/i.exec(row);
  if (!stop) return;
  const value = Number(stop[1] ?? stop[2]);
  if (value >= 0.7 && value <= 45) return 'f/' + value;
}

// Some versions share a focal range and marketing name across mounts.
// Require both retail identifiers and the exact optical description.
const editions = [
  // https://www.tamron.com/jp/consumer/lenses/data/af-lens/a031/ (AF 28–200 A031)
  // https://www.mapcamera.com/item/4960371004747 (A031E Canon EF)
  { brand: 'Tamron', part: 'A031E', barcode: '4960371004747', mount: 'Canon EF', focus: 'Auto',
    title: /^Tamron 28-200mm f\/3\.8-5\.6 XR Di Lens for Canon EF$/i },
  // https://www.sigma-global.com/en/lenses/105_28_os/ (Canon barcode, HSM and manual override)
  // https://www.barcodelookup.com/085126258542
  { brand: 'Sigma', part: '258101', barcode: '085126258542', mount: 'Canon EF', focus: 'Auto & Manual',
    title: /^Sigma 105mm f\/2\.8 EX DG Macro Lens for Canon EF$/i },
  // https://www.tamron.com/global/consumer/lenses/a011/
  // https://www.bhphotovideo.com/c/product/1013957-REG/tamron_a011_n_sp_150_600mm_f_5_6_3_di.html
  // https://www.barcodelookup.com/725211011033
  { brand: 'Tamron', part: 'AFA011N-700', barcode: '725211011033', mount: 'Nikon F', focus: 'Auto & Manual',
    title: /^Tamron SP 150-600mm f\/5-6\.3 Di VC USD Lens for Nikon(?: F)?$/i },
];

function confirmedEdition(input: PhotoInput | undefined, review: string[]) {
  if (!input?.upc || !input.mpn || input.variantSku !== input.sku || input.categoryId !== '3323') return;
  const sameBarcode = (value: string, barcode: string) =>
    /^\d{11,13}$/.test(value) && value.padStart(13, '0') === barcode.padStart(13, '0');
  const edition = editions.find(item => sameBarcode(input.upc!, item.barcode));
  if (!edition) return;
  const exactTitle = (value: string) =>
    edition.title.test(normalize(value.replace(/\s*\*USED\*\s*$/i, '').replace(/\s*\(#[\w-]+\)\s*$/i, '')));
  const expected = new Map([['brand', edition.brand], ['mpn', edition.part], ['mount', edition.mount]]);
  const conflict = Object.entries(input.existing).some(([name, values]) => {
    const key = name.toLowerCase();
    if (key === 'upc' || key === 'ean') return values.some(v => !sameBarcode(v, edition.barcode));
    const match = expected.get(key);
    return match && values.some(v => v.toLowerCase() !== match.toLowerCase());
  });
  if (conflict || input.brand?.toLowerCase() !== edition.brand.toLowerCase()
    || input.mpn !== edition.part || !input.sku.startsWith(edition.part + '-U')
    || !exactTitle(input.title) || (input.draftTitle && !exactTitle(input.draftTitle))) {
    review.push('Check the lens title, part number and mount against the barcode.');
    return;
  }
  return edition;
}

// The seller's front-ring photograph for this one unit reads
// MAMIYA-SEKOR C 1:2.8 f=55mm. No barcode identifies the C edition.
// https://kamerastore.com/products/mamiya-55mm-f2-8-sekor-c-mamiya-645
function verifiedSekorC(input: PhotoInput | undefined, rows: readonly string[], features: string[]) {
  const title = 'Mamiya Sekor 55mm f/2.8 Lens for 645 (#915) *USED*';
  return input?.sku === 'MAM64555-U915' && input.variantSku === input.sku
    && input.categoryId === '3323' && input.brand === 'Mamiya' && input.mpn === 'MAM64555'
    && input.upc === null && input.title === title && (!input.draftTitle || input.draftTitle === title)
    && input.imageUrls?.some(url =>
      /^https:\/\/cdn\.shopify\.com\/(?:[^?#]+\/)?MAM64555-U915-006-2f1a9a980d65\.png\?v=1798745300$/.test(url)) === true
    && rows[0] === title && rows.includes('Lens Mount: Mamiya 645')
    && ['Mamiya 645 mount', '55mm focal length', 'f/2.8 maximum aperture'].every(row => features.includes(row))
    && Object.entries(input.existing).every(([name, values]) => {
      switch (name.toLowerCase()) {
        case 'brand': return values.every(v => v === 'Mamiya');
        case 'mpn': return values.every(v => v === input.mpn);
        case 'mount': return values.every(v => v === 'Mamiya 645');
        case 'model': case 'upc': case 'ean': return false;
        default: return true;
      }
    });
}

export function lensSourceFacts(title: string, rows: readonly string[], review: string[], input?: PhotoInput) {
  const subject = normalize(title.split(/\s+(?:with\b|w\/)/i)[0]!);
  const facts: Record<string, string[]> = {};
  if (/\b(?:camera|body|kit|SLR|DSLR|mirrorless|adapter|cap|hood|filter|collar|converter|case|bag|cover|protector)\b/i.test(subject)
    || !/\blens\b|\d\s*mm\b/i.test(subject)) return facts;
  if ((subject.match(/\d\s*mm\b/gi)?.length ?? 0) > 1 || /\b(?:no|without|broken|failed)\s+(?:AF|autofocus)\b/i.test(subject)) {
    review.push('Check the lens identity and focus details in the title.');
    return facts;
  }

  const optical = deriveLensAspects(subject + ' Lens');
  const features = featureRows(rows);
  const mountNames = lensMounts(subject);
  const edition = confirmedEdition(input, review);
  if (edition) mountNames.push(edition.mount);
  // The store also puts a separate "Lens Mount" line just before Includes.
  // Never scan the accessory list, compatibility notes or description prose.
  for (const row of rows.slice(0, 20)) {
    if (/^(?:includes|key features|specifications|compatibility|accessories|product overview)\b/i.test(row)) break;
    const label = /^lens mount:\s*([a-z0-9 /-]{1,40})$/i.exec(row);
    if (label) {
      const names = lensMounts(label[1]);
      const direct = names.some(name => name.toLowerCase() === label[1].toLowerCase())
        || /^(?:Mamiya M645|Sony FE)$/i.test(label[1]);
      if (direct || names.length > 1) mountNames.push(...names);
    }
  }
  const focals = new Set(optical['Focal Length'] ?? []);
  const aperture = optical['Maximum Aperture']?.[0];
  const stops = new Set(aperture ? ['f/' + Number(aperture.slice(2))] : []);
  let autofocus = !!edition || auto.test(subject)
    || /^Tamron\b.*\bDi\b.*\b(?:USD|VXD)(?: G2)? Lens\b/i.test(subject);
  let manualFocus = manual.test(subject) || verifiedSekorC(input, rows, features);
  for (const row of features) {
    if (/^(?:lens mount|mount):|^.{1,35}\bmount\b/i.test(row)) mountNames.push(...lensMounts(row));
    const stop = maximumAperture(row);
    if (stop) stops.add(stop);
    const length = /^(\d{1,4}(?:\.\d)?(?:-\d{1,4})?)\s*mm (?:(?:fixed |telephoto )?focal length|focal range|(?:wide-angle |standard |wide-to-telephoto )?zoom range)\b/i.exec(row);
    if (length) focals.add(length[1] + 'mm');
    if (/^(?:(?:dual|double|four) )?(?:XD |VXD )?linear motors? (?:for )?auto[- ]?focus(?: drive)?\.?$/i.test(row)
      || (/^Sony FE\b/i.test(subject) && /^(?:dual|four) XD linear focus motors\.?$/i.test(row))) {
      autofocus = true;
    }
    if (/^(?:focus(?: type)?:\s*)?(?:(?:hyper sonic|silent wave|dc)[- ]motor |(?:AF-S|HSM|USM|STM)\b|auto[- ]?focus\b|manual[- ]focus\b|(?:nikon|canon) \w+[- ]mount )/i.test(row)) {
      autofocus ||= auto.test(row);
      manualFocus ||= manual.test(row);
    }
  }
  const [focal] = focals;
  if (focals.size > 1) review.push('Check the conflicting lens focal lengths in Shopify.');
  else if (focal) facts['Focal Length'] = [focal];
  if (new Set(mountNames).size > 1) review.push('Check the conflicting lens mounts in Shopify.');
  else if (mountNames.length) facts.Mount = [mountNames[0]!];
  if (stops.size > 1) review.push('Check the conflicting maximum apertures in Shopify.');
  else if (stops.size) facts['Maximum Aperture'] = [...stops];
  if (manualFocus && autofocus && !/\b(?:AF\s*\/\s*MF|auto(?:focus)? (?:and|&) manual)\b/i.test(subject)) {
    review.push('Check the conflicting focus types in Shopify.');
  } else if (manualFocus || autofocus) {
    facts['Focus Type'] = [edition?.focus ?? (manualFocus && autofocus ? 'Auto & Manual' : manualFocus ? 'Manual' : 'Auto')];
  }

  // Zoom is a focal range. A Micro-Nikkor is a macro lens. For primes,
  // consider sensor coverage before assigning a field-of-view class.
  if (/\b(?:macro|micro[- ]nikkor)\b/i.test(subject)
    || (/^Nikon\b.*\bMicro Lens\b/i.test(subject) && features.some(row => /^1:1 life-size\b/i.test(row)))) facts.Type = ['Macro'];
  else if (/\bfisheye\b/i.test(subject)) facts.Type = ['Fisheye'];
  else if (focal?.includes('-') || /\bzoom\b/i.test(subject)) facts.Type = ['Zoom'];
  else if (/\bwide[- ]angle\b/i.test(subject)) facts.Type = ['Wide Angle'];
  else if (/\btelephoto\b/i.test(subject)) facts.Type = ['Telephoto'];
  else if (/\bstandard\b/i.test(subject)) facts.Type = ['Standard'];
  else if (focal) {
    const length = parseFloat(focal);
    const crop = /\b(?:DX|APS-C|EF-S|RF-S|XF|XC)\b/i.test(subject) || /\bsigma\b.*\bDC\b/i.test(subject);
    const full = /\b(?:FX|DG|full[- ]frame|Sony FE)\b/i.test(subject) || facts.Mount?.[0] === 'Canon EF'
      || features.some(row => /\b(?:full[- ]frame|FX)[- ](?:coverage|image circle|format)\b/i.test(row));
    // 55mm on 645 has a field of view comparable to 34mm on full frame.
    // This does not distinguish a manual Sekor C from a later AF version.
    if (facts.Mount?.[0] === 'Mamiya 645' && focal === '55mm'
      && /^Mamiya Sekor\b/i.test(subject)) facts.Type = ['Wide Angle'];
    else if (length >= 85 && facts.Mount?.[0] !== 'Fujifilm G') facts.Type = ['Telephoto'];
    else if (full && !crop) facts.Type = [length <= 35 ? 'Wide Angle' : 'Standard'];
  }
  return facts;
}
