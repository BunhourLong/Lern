// Every on-screen string. Khmer (M7.A10) adds a second object of this type plus a header switch.
export const strings = {
  app: { name: 'Lern Admin', title: (page: string) => `${page} – Lern Admin` },
  layout: { skipToContent: 'Skip to main content' },
  nav: { label: 'Main', home: 'Home' },
  home: { title: 'Home' },
  notFound: { title: 'Page not found', home: 'Back to home' },
};

export type Strings = typeof strings;
