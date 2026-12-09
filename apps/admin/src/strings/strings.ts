// Every on-screen string. Khmer (M7.A10) adds a second object of this type plus a header switch.
export const strings = {
  app: { name: 'Lern Admin', title: (page: string) => `${page} – Lern Admin` },
  auth: {
    checking: 'Checking your session…',
    checkFailed: 'Could not check your session. Try again.',
    retry: 'Try again',
    login: {
      title: 'Sign in',
      email: 'Email',
      password: 'Password',
      invalidCredentials: 'Email or password is incorrect.',
      rateLimited: 'Too many sign-in attempts. Try again later.',
      failed: 'Sign-in failed. Try again.',
    },
    callback: {
      title: 'Verify sign-in',
      pending: 'Verifying your sign-in…',
      failed: 'Verification failed. Sign in again.',
      back: 'Back to sign in',
    },
    logout: { action: 'Sign out', failed: 'Sign-out failed. Try again.' },
  },
  layout: { skipToContent: 'Skip to main content' },
  nav: { label: 'Main', home: 'Home' },
  home: { title: 'Home' },
  forbidden: {
    title: 'Access denied',
    message: 'You do not have permission to view this page.',
    home: 'Back to home',
  },
  notFound: { title: 'Page not found', home: 'Back to home' },
};

export type Strings = typeof strings;
