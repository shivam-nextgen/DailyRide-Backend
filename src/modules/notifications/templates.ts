import type { Language } from '../../types/enums.js';
import type { NotificationChannel } from '../../services/notifications/notification-provider.js';

export type NotificationCategory = 'critical' | 'transactional' | 'promotional';

export interface LocalizedText {
  title: string;
  body: string;
}

export interface NotificationTemplate {
  readonly id: string;
  readonly category: NotificationCategory;
  readonly defaultChannels: readonly NotificationChannel[];
  readonly locales: Readonly<Record<Language, LocalizedText>>;
}

export const NOTIFICATION_TEMPLATES = {
  'booking.confirmed': {
    id: 'booking.confirmed',
    category: 'transactional',
    defaultChannels: ['push', 'sms'],
    locales: {
      en: {
        title: 'Booking confirmed',
        body: 'Your seat on ride {{rideCode}} is confirmed. Pickup at {{pickupName}}.',
      },
      hi: {
        title: 'बुकिंग कन्फर्म हो गई',
        body: 'राइड {{rideCode}} में आपकी सीट कन्फर्म है। पिकअप: {{pickupName}}।',
      },
      gu: {
        title: 'બુકિંગ કન્ફર્મ થઈ ગયું',
        body: 'રાઇડ {{rideCode}} માં તમારી સીટ કન્ફર્મ છે. પિકઅપ: {{pickupName}}.',
      },
    },
  },
  'booking.rejected': {
    id: 'booking.rejected',
    category: 'transactional',
    defaultChannels: ['push'],
    locales: {
      en: {
        title: 'Booking request declined',
        body: 'Your request for ride {{rideCode}} was declined. Your wallet hold has been released.',
      },
      hi: {
        title: 'बुकिंग अनुरोध अस्वीकृत',
        body: 'राइड {{rideCode}} के लिए आपका अनुरोध अस्वीकृत हुआ। वॉलेट होल्ड रिलीज़ कर दिया गया है।',
      },
      gu: {
        title: 'બુકિંગ વિનંતી નકારવામાં આવી',
        body: 'રાઇડ {{rideCode}} માટે તમારી વિનંતી નકારાઈ. વૉલેટ હોલ્ડ રિલીઝ કરી દેવામાં આવ્યો છે.',
      },
    },
  },
  'booking.expired': {
    id: 'booking.expired',
    category: 'transactional',
    defaultChannels: ['push'],
    locales: {
      en: {
        title: 'Booking request expired',
        body: 'Your request for ride {{rideCode}} expired before approval. Wallet hold released.',
      },
      hi: {
        title: 'बुकिंग अनुरोध समाप्त',
        body: 'मंजूरी से पहले राइड {{rideCode}} का अनुरोध समाप्त हो गया। वॉलेट होल्ड रिलीज़ हुआ।',
      },
      gu: {
        title: 'બુકિંગ વિનંતી સમાપ્ત',
        body: 'મંજૂરી પહેલાં રાઇડ {{rideCode}} ની વિનંતી સમાપ્ત થઈ. વૉલેટ હોલ્ડ રિલીઝ થયો.',
      },
    },
  },
  'booking.cancelled_by_passenger': {
    id: 'booking.cancelled_by_passenger',
    category: 'transactional',
    defaultChannels: ['push'],
    locales: {
      en: {
        title: 'Passenger cancelled booking',
        body: 'Booking {{bookingId}} on ride {{rideCode}} was cancelled by the passenger.',
      },
      hi: {
        title: 'यात्री ने बुकिंग रद्द की',
        body: 'राइड {{rideCode}} की बुकिंग {{bookingId}} यात्री द्वारा रद्द कर दी गई।',
      },
      gu: {
        title: 'મુસાફરે બુકિંગ રદ કર્યું',
        body: 'રાઇડ {{rideCode}} નું બુકિંગ {{bookingId}} મુસાફર દ્વારા રદ કરાયું.',
      },
    },
  },
  'booking.cancelled_by_driver': {
    id: 'booking.cancelled_by_driver',
    category: 'transactional',
    defaultChannels: ['push', 'sms'],
    locales: {
      en: {
        title: 'Driver cancelled ride',
        body: 'Ride {{rideCode}} was cancelled by the driver. 100% of your hold has been refunded.',
      },
      hi: {
        title: 'ड्राइवर ने राइड रद्द की',
        body: 'राइड {{rideCode}} ड्राइवर द्वारा रद्द की गई। आपका 100% होल्ड रिफंड कर दिया गया है।',
      },
      gu: {
        title: 'ડ્રાઇવરે રાઇડ રદ કરી',
        body: 'રાઇડ {{rideCode}} ડ્રાઇવર દ્વારા રદ કરાઈ. તમારો 100% હોલ્ડ રિફંડ થયો છે.',
      },
    },
  },
  'booking.picked_up': {
    id: 'booking.picked_up',
    category: 'transactional',
    defaultChannels: ['push'],
    locales: {
      en: {
        title: 'Pickup verified',
        body: 'Your trip on ride {{rideCode}} has started. Have a safe ride!',
      },
      hi: {
        title: 'पिकअप सत्यापित',
        body: 'राइड {{rideCode}} शुरू हो चुकी है। आपकी यात्रा सुरक्षित हो!',
      },
      gu: {
        title: 'પિકઅપ ચકાસાયું',
        body: 'રાઇડ {{rideCode}} શરૂ થઈ ગઈ છે. તમારી મુસાફરી સુરક્ષિત રહે!',
      },
    },
  },
  'booking.completed': {
    id: 'booking.completed',
    category: 'transactional',
    defaultChannels: ['push', 'email'],
    locales: {
      en: {
        title: 'Ride completed',
        body: 'Ride {{rideCode}} completed. Final fare: Rs {{amountRupees}}.',
      },
      hi: {
        title: 'राइड पूरी हुई',
        body: 'राइड {{rideCode}} पूरी हुई। अंतिम किराया: ₹{{amountRupees}}।',
      },
      gu: {
        title: 'રાઇડ પૂર્ણ થઈ',
        body: 'રાઇડ {{rideCode}} પૂર્ણ થઈ. અંતિમ ભાડું: ₹{{amountRupees}}.',
      },
    },
  },
  'booking.settled': {
    id: 'booking.settled',
    category: 'transactional',
    defaultChannels: ['push', 'email'],
    locales: {
      en: {
        title: 'Payment settled',
        body: 'Settlement complete for ride {{rideCode}}: Rs {{amountRupees}}.',
      },
      hi: {
        title: 'भुगतान सेटल हुआ',
        body: 'राइड {{rideCode}} का भुगतान सेटल हुआ: ₹{{amountRupees}}।',
      },
      gu: {
        title: 'ચુકવણી સેટલ થઈ',
        body: 'રાઇડ {{rideCode}} ની ચુકવણી સેટલ થઈ: ₹{{amountRupees}}.',
      },
    },
  },
  'wallet.topup_credited': {
    id: 'wallet.topup_credited',
    category: 'transactional',
    defaultChannels: ['push', 'email'],
    locales: {
      en: {
        title: 'Wallet credited',
        body: 'Rs {{amountRupees}} has been added to your Daily Ride wallet.',
      },
      hi: {
        title: 'वॉलेट में राशि जोड़ी गई',
        body: 'आपके डेली राइड वॉलेट में ₹{{amountRupees}} जोड़े गए हैं।',
      },
      gu: {
        title: 'વૉલેટમાં રકમ ઉમેરાઈ',
        body: 'તમારા ડેલી રાઇડ વૉલેટમાં ₹{{amountRupees}} ઉમેરવામાં આવ્યા છે.',
      },
    },
  },
  'payout.paid': {
    id: 'payout.paid',
    category: 'transactional',
    defaultChannels: ['push', 'sms', 'email'],
    locales: {
      en: {
        title: 'Payout processed',
        body: 'Your payout of Rs {{amountRupees}} has been sent to your bank account.',
      },
      hi: {
        title: 'पेआउट भेज दिया गया',
        body: '₹{{amountRupees}} का आपका पेआउट बैंक खाते में भेज दिया गया है।',
      },
      gu: {
        title: 'પેઆઉટ મોકલવામાં આવ્યું',
        body: '₹{{amountRupees}} નું તમારું પેઆઉટ તમારા બેંક ખાતામાં મોકલાયું છે.',
      },
    },
  },
  'payout.failed': {
    id: 'payout.failed',
    category: 'transactional',
    defaultChannels: ['push', 'sms'],
    locales: {
      en: {
        title: 'Payout failed',
        body: 'Your payout of Rs {{amountRupees}} failed. Funds have been returned to your wallet.',
      },
      hi: {
        title: 'पेआउट विफल रहा',
        body: '₹{{amountRupees}} का पेआउट विफल रहा। राशि वॉलेट में वापस कर दी गई है।',
      },
      gu: {
        title: 'પેઆઉટ નિષ્ફળ ગયું',
        body: '₹{{amountRupees}} નું પેઆઉટ નિષ્ફળ ગયું. રકમ વૉલેટમાં પરત કરી દેવાઈ છે.',
      },
    },
  },
  'sos.alert': {
    id: 'sos.alert',
    category: 'critical',
    defaultChannels: ['push', 'sms', 'email'],
    locales: {
      en: {
        title: 'SOS Emergency Alert',
        body: 'Emergency SOS triggered on ride {{rideCode}}. Location: {{locationSummary}}.',
      },
      hi: {
        title: 'आपातकालीन SOS अलर्ट',
        body: 'राइड {{rideCode}} पर SOS अलर्ट सक्रिय हुआ। स्थान: {{locationSummary}}।',
      },
      gu: {
        title: 'ઈમરજન્સી SOS એલર્ટ',
        body: 'રાઇડ {{rideCode}} પર SOS એલર્ટ શરૂ થયું. સ્થળ: {{locationSummary}}.',
      },
    },
  },
  'promo.offer': {
    id: 'promo.offer',
    category: 'promotional',
    defaultChannels: ['push'],
    locales: {
      en: {
        title: '{{headline}}',
        body: '{{message}}',
      },
      hi: {
        title: '{{headline}}',
        body: '{{message}}',
      },
      gu: {
        title: '{{headline}}',
        body: '{{message}}',
      },
    },
  },
} as const satisfies Record<string, NotificationTemplate>;

export type NotificationTemplateId = keyof typeof NOTIFICATION_TEMPLATES;

const PLACEHOLDER_REGEX = /\{\{([a-zA-Z0-9_]+)\}\}/g;

function sanitizeVarValue(value: unknown): string {
  const str =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : '';
  // Strip ASCII control characters so rendered push/SMS/email text cannot inject headers/newlines.
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : str.charAt(i);
  }
  return out.trim();
}

export function getNotificationTemplate(templateId: string): NotificationTemplate | undefined {
  return (NOTIFICATION_TEMPLATES as Readonly<Record<string, NotificationTemplate>>)[templateId];
}

export interface RenderedNotification {
  templateId: string;
  category: NotificationCategory;
  locale: Language;
  title: string;
  body: string;
  defaultChannels: readonly NotificationChannel[];
}

/**
 * Renders a localized notification template safely using exact placeholder substitution.
 * Falls back to `'en'` when an unknown locale is provided.
 * Throws if any required placeholder variable is missing so malformed notifications never ship.
 */
export function renderNotificationTemplate(
  templateId: NotificationTemplateId,
  variables: Record<string, string | number | boolean>,
  requestedLocale?: string,
): RenderedNotification {
  const template = NOTIFICATION_TEMPLATES[templateId];
  const locale: Language =
    requestedLocale === 'hi' || requestedLocale === 'gu' || requestedLocale === 'en'
      ? requestedLocale
      : 'en';
  const copy = template.locales[locale];

  const interpolate = (text: string): string =>
    text.replace(PLACEHOLDER_REGEX, (_match, key: string) => {
      if (!(key in variables)) {
        throw new Error(`Missing template variable "${key}" for "${templateId}"`);
      }
      return sanitizeVarValue(variables[key]);
    });

  return {
    templateId: template.id,
    category: template.category,
    locale,
    title: interpolate(copy.title),
    body: interpolate(copy.body),
    defaultChannels: template.defaultChannels,
  };
}
