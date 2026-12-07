import type { Guide } from './types';

export const buyingTicketsSafely: Guide = {
  slug: 'buying-tickets-safely',
  title: 'Buying tickets safely',
  summary: 'Where to buy, how to spot a scam, and what happens if an event is cancelled.',
  category: 'tickets',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Start from the official link',
      blocks: [
        {
          kind: 'paragraph',
          text: "The safest way to buy is to start on the event's own website and follow its link to the official seller. On The Drop, each ticket link on an event page is labeled as official or resale, so you can tell which is which.",
        },
        {
          kind: 'paragraph',
          text: "Watch out for lookalike sites and ads that copy an event's name and look.",
        },
      ],
    },
    {
      heading: 'Official resale vs everything else',
      blocks: [
        {
          kind: 'list',
          items: [
            'Some events name an official resale or exchange, through their ticket seller or a partner app.',
            'Some have no resale at all, and say so.',
            'To find out, search the event\'s FAQ for "resale", "exchange" or "transfer".',
          ],
        },
        {
          kind: 'paragraph',
          text: "Official resale reissues the ticket to you, so you're not relying on a stranger's word that it's real.",
        },
        {
          kind: 'callout',
          tone: 'info',
          text: "The safest resale is the one named on the event's own website.",
        },
      ],
    },
    {
      heading: 'Scam warning signs',
      blocks: [
        {
          kind: 'list',
          items: [
            'A price far below what everyone else is charging.',
            'Pressure to pay fast, before "someone else" does.',
            'Payment that can\'t be reversed: gift cards, wire transfers, or sending money as "friends and family" in a payment app.',
            'A screenshot or PDF offered as proof that the ticket is real.',
            "A seller who won't use the platform's official transfer.",
          ],
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: 'Someone running an "official" ticket-exchange group on social media? Check the event\'s own FAQ first. Some events say no such group exists.',
        },
      ],
    },
    {
      heading: 'Paying safely',
      blocks: [
        {
          kind: 'list',
          items: [
            'Pay through the ticket platform, not outside it.',
            'Use a payment method that offers buyer protection.',
            'What you can get back if something goes wrong depends on your card issuer or payment app, so check their terms.',
          ],
        },
      ],
    },
    {
      heading: 'Secondhand wristbands and will call',
      blocks: [
        {
          kind: 'list',
          items: [
            "You can't tell whether a physical wristband is real, or already registered, just by looking at it.",
            'If a band has been registered, it may be tied to the original buyer.',
            "Tickets held at will call under someone else's name may need that person's ID or paperwork to pick up.",
          ],
        },
      ],
    },
    {
      heading: 'Cancelled, postponed or cut short',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Read the terms when you buy. "Rain or shine" and "all sales final" are common.',
        },
        {
          kind: 'list',
          items: [
            'Postponed: you can often keep your ticket for the new date or ask for a refund.',
            'Cancelled: refunds usually go through the seller you bought from.',
            'Cut short, like a day lost to weather: policies vary, and events sometimes change them after the fact. Follow the official announcements.',
            "Bought through resale? The resale platform's guarantee usually decides what you get back.",
          ],
        },
        {
          kind: 'paragraph',
          text: 'Refund rules vary by event and by state. Keep your confirmation emails until well after the event.',
        },
      ],
    },
    {
      heading: "If you think you've been scammed",
      blocks: [
        {
          kind: 'list',
          items: [
            'Contact the ticket platform you used.',
            'Contact your bank or card issuer as soon as you can.',
            'Report it to the Federal Trade Commission at ReportFraud.ftc.gov.',
          ],
        },
      ],
    },
  ],
  sources: [
    { label: 'Federal Trade Commission: ReportFraud', url: 'https://reportfraud.ftc.gov/' },
  ],
  related: ['ticket-types-explained', 'your-first-rave', 'your-first-festival'],
};
