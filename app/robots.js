import { publicBaseUrl, publicUrl } from '../lib/public-url.js';
import { BLOCKED_BOTS } from '../lib/blocked-bots.js';

const BASE_URL = publicBaseUrl();

export default function robots() {
  const publicRules = {
    allow: ['/', '/api/events'],
    disallow: ['/api/', '/admin/'],
    crawlDelay: 10,
  };

  return {
    rules: [
      { userAgent: '*', ...publicRules },
      // SEO-index crawlers: no users, but they kept Neon awake (lib/blocked-bots.js).
      { userAgent: BLOCKED_BOTS, disallow: '/' },
    ],
    sitemap: publicUrl('sitemap.xml'),
    host: BASE_URL,
  };
}
