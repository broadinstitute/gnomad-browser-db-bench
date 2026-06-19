/**
 * Figure export — SVG (vector, the publication artifact) and PDF.
 *
 * The core is `ensureSvgNamespaces`, a PURE string→string function: given the
 * serialized markup of an `<svg>`, it stamps the SVG/xlink namespaces, prepends
 * the XML declaration, and injects a white background rect. Because it works on a
 * string, scripts/selftest.ts can feed it the EXACT markup react-dom/server
 * renders for a figure and assert the export is a valid standalone SVG — testing
 * "export works" against the real rendered figure, no browser needed.
 *
 * `serializeSvg` (DOM) just serializes a live node and defers to it; the
 * download wrappers are thin and never reach the node selftest.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/**
 * Make a serialized `<svg>` markup string a standalone, namespaced SVG document
 * with a white background. Pure: same input → same output, no DOM.
 */
export function ensureSvgNamespaces(svgMarkup: string): string {
  const openMatch = svgMarkup.match(/<svg\b[^>]*>/i);
  if (!openMatch) return svgMarkup;
  let openTag = openMatch[0];

  if (!/\sxmlns=/.test(openTag)) {
    openTag = openTag.replace(/<svg\b/i, `<svg xmlns="${SVG_NS}"`);
  }
  if (!/\sxmlns:xlink=/.test(openTag)) {
    openTag = openTag.replace(/<svg\b/i, `<svg xmlns:xlink="${XLINK_NS}"`);
  }

  const bgRect = '<rect x="0" y="0" width="100%" height="100%" fill="#ffffff"/>';
  const rebuilt = svgMarkup.replace(openMatch[0], `${openTag}${bgRect}`);
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n${rebuilt}`;
}

/** True iff `markup` is a well-formed standalone SVG document (cheap checks). */
export function isStandaloneSvg(markup: string): boolean {
  return (
    markup.startsWith('<?xml') &&
    /<svg\b[^>]*\sxmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(markup) &&
    markup.includes('fill="#ffffff"') &&
    /<\/svg>\s*$/.test(markup)
  );
}

/** Serialize a live `<svg>` element to a standalone SVG document string. */
export function serializeSvg(svg: SVGSVGElement): string {
  return ensureSvgNamespaces(new XMLSerializer().serializeToString(svg));
}

/** Numeric (width,height) of an `<svg>` from its attributes (fallbacks safe). */
export function svgSize(svg: SVGSVGElement): { width: number; height: number } {
  const width = parseFloat(svg.getAttribute('width') ?? '') || svg.clientWidth || 640;
  const height = parseFloat(svg.getAttribute('height') ?? '') || svg.clientHeight || 360;
  return { width, height };
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download a figure as a standalone .svg (vector). Browser only. */
export function downloadSvg(svg: SVGSVGElement, filename: string): void {
  triggerDownload(new Blob([serializeSvg(svg)], { type: 'image/svg+xml;charset=utf-8' }), filename);
}

/**
 * Download a figure as a vector PDF via jsPDF + svg2pdf.js (dynamic-imported so
 * the heavy deps never load until export runs and never reach the node
 * selftest). Falls back to the SVG download if the PDF pipeline is unavailable.
 */
export async function downloadPdf(svg: SVGSVGElement, filename: string): Promise<void> {
  const { width, height } = svgSize(svg);
  try {
    const { jsPDF } = await import('jspdf');
    await import('svg2pdf.js');
    const pdf = new jsPDF({
      orientation: width >= height ? 'landscape' : 'portrait',
      unit: 'pt',
      format: [width, height],
    });
    await (pdf as unknown as { svg: (el: Element, opts: { width: number; height: number }) => Promise<void> }).svg(
      svg,
      { width, height },
    );
    pdf.save(filename);
  } catch (err) {
    console.warn('PDF export unavailable, falling back to SVG:', err);
    downloadSvg(svg, filename.replace(/\.pdf$/, '.svg'));
  }
}
