/** The structured store design the API validates (`PUT /stores/:id/theme`): tokens and presets, never HTML or CSS. */
export interface StoreTheme {
  version: 1;
  palette: { primary: string; accent: string | null; background: string; surface: string; text: string; muted: string | null };
  fontPair: 'modern-sans' | 'classic-serif' | 'humanist' | 'rounded' | 'elegant' | 'tech';
  radius: 'none' | 'sm' | 'md' | 'lg' | 'full';
  density: 'compact' | 'comfortable' | 'spacious';
  layout: {
    header: 'left' | 'centered' | 'minimal';
    hero: 'none' | 'banner' | 'split' | 'centered';
    grid: 'grid-2' | 'grid-3' | 'grid-4' | 'list';
    card: 'flat' | 'bordered' | 'shadow' | 'overlay';
    footer: 'simple' | 'columns';
  };
  hero: { headline: string; subheadline: string | null; ctaLabel: string };
  sections: ('featured' | 'about' | 'benefits' | 'contact')[];
  about: string | null;
  benefits: { title: string; text: string }[];
}

export function makeTheme(overrides: Partial<StoreTheme> = {}): StoreTheme {
  return {
    version: 1,
    palette: { primary: '#7c3aed', accent: null, background: '#ffffff', surface: '#f6f7f9', text: '#1a2230', muted: '#5b6675' },
    fontPair: 'modern-sans',
    radius: 'md',
    density: 'comfortable',
    layout: { header: 'left', hero: 'banner', grid: 'grid-3', card: 'bordered', footer: 'simple' },
    hero: { headline: 'Bem-vindo à nossa vitrine', subheadline: 'Produtos selecionados', ctaLabel: 'Ver produtos' },
    sections: ['featured', 'about', 'benefits'],
    about: 'Importamos do Paraguai e enviamos para todo o Brasil.',
    benefits: [{ title: 'Envio rastreado', text: 'Acompanhe cada pedido' }],
    ...overrides,
  };
}

/** "#7c3aed" -> "rgb(124, 58, 237)", the form browsers report for computed colors. */
export function hexToRgb(hex: string): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}
