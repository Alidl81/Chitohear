import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Chitohear — با هم گوش کنیم',
  description: 'اتاق‌های موسیقی زنده، پلی‌لیست شخصی و گفت‌وگوی هم‌زمان',
  applicationName: 'Chitohear'
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#090d19'
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="fa" dir="rtl">
      <body>{children}</body>
    </html>
  );
}
