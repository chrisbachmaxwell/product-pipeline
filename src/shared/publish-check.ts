// Only fixed labels may leave the verification CLI. An operator can enter
// arbitrary custom aspect keys, so unknown names stay out of incident text.
const PHOTO_FIELDS = new Set([
  'Brand', 'MPN', 'Model', 'Type', 'Series', 'Mount', 'Focus Type', 'Maximum Aperture',
  'Focal Length', 'Features', 'Compatible Brand', 'Compatible Model', 'Compatible Filter Size',
  'Screen Size', 'Maximum Resolution', 'Battery Type', 'Charger Included', 'Optical Zoom',
  'Color', 'Format', 'Lens Fitting', 'UPC', 'EAN',
]);

export function photoFieldLabel(name: unknown): string {
  return typeof name === 'string' && PHOTO_FIELDS.has(name) ? name : 'Other field';
}
