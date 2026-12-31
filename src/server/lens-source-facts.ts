import { deriveLensAspects } from './camera-aspect-derivation.js';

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
  const stop = /^(?:max(?:imum)? aperture:?\s*f\/?(\d{1,2}(?:\.\d{1,2})?)\b|f\/?(\d{1,2}(?:\.\d{1,2})?)\b(?:-\d+(?:\.\d+)?)?\s+max(?:imum)? aperture\b)/i.exec(row);
  if (!stop) return;
  const value = Number(stop[1] ?? stop[2]);
  if (value >= 0.7 && value <= 45) return 'f/' + value;
}

export function lensSourceFacts(title: string, rows: readonly string[], review: string[]) {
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
  const focals = new Set(optical['Focal Length'] ?? []);
  const aperture = optical['Maximum Aperture']?.[0];
  const stops = new Set(aperture ? ['f/' + Number(aperture.slice(2))] : []);
  let autofocus = auto.test(subject);
  let manualFocus = manual.test(subject);
  for (const row of features) {
    if (/^(?:lens mount|mount):|^.{1,35}\bmount\b/i.test(row)) mountNames.push(...lensMounts(row));
    const stop = maximumAperture(row);
    if (stop) stops.add(stop);
    const length = /^(\d{1,4}(?:\.\d)?(?:-\d{1,4})?)\s*mm (?:fixed )?focal length\b/i.exec(row);
    if (length) focals.add(length[1] + 'mm');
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
    facts['Focus Type'] = [manualFocus && autofocus ? 'Auto & Manual' : manualFocus ? 'Manual' : 'Auto'];
  }

  // Zoom is a focal range. A Micro-Nikkor is a macro lens. For primes,
  // consider sensor coverage before assigning a field-of-view class.
  if (/\b(?:macro|micro[- ]nikkor)\b/i.test(subject)) facts.Type = ['Macro'];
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
    if (length >= 85 && facts.Mount?.[0] !== 'Fujifilm G') facts.Type = ['Telephoto'];
    else if (full && !crop) facts.Type = [length <= 35 ? 'Wide Angle' : 'Standard'];
  }
  return facts;
}
