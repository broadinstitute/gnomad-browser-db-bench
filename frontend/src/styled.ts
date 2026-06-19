/**
 * styled-components default-export normalizer.
 *
 * styled-components v6 ships no ESM `exports` map, so `import styled from
 * 'styled-components'` resolves to the styled FUNCTION under bundlers (Vite) but
 * to the CJS namespace OBJECT under Node's ESM loader (where the function is at
 * `.default`). The dashboard renders under both — Vite in the browser and
 * react-dom/server in scripts/selftest.ts — so we normalize here and import
 * `styled` from this module everywhere instead of from the package directly.
 */
import styledImport from 'styled-components';

const styled = (
  typeof styledImport === 'function'
    ? styledImport
    : (styledImport as unknown as { default: typeof styledImport }).default
) as typeof styledImport;

export default styled;
