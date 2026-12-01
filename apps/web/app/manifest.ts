import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Chitohear — با هم گوش کنیم',
    short_name: 'Chitohear',
    description: 'اتاق‌های موسیقی زنده، پلی‌لیست شخصی و گوش‌دادن گروهی هم‌زمان',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    orientation: 'any',
    background_color: '#080c17',
    theme_color: '#090d19',
    lang: 'fa',
    dir: 'rtl',
    categories: ['music', 'social'],
    prefer_related_applications: false,
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  };
}
