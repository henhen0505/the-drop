import type { Guide } from './types';

export const ticketTypesExplained: Guide = {
  slug: 'ticket-types-explained',
  title: 'Ticket types explained',
  summary: 'GA, VIP, tiers, add-ons, wristbands and mobile tickets, and what each gets you.',
  category: 'tickets',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'GA, GA+ and VIP',
      blocks: [
        {
          kind: 'list',
          items: [
            'GA (general admission) is the standard ticket.',
            'GA+ is a middle tier at some events. The extras vary: a separate entrance, nicer restrooms or a viewing area.',
            'VIP usually adds lounges, viewing platforms, better restrooms and a separate entrance. VIP is sometimes 21+.',
            'At clubs, the closest thing to VIP is table or bottle service.',
          ],
        },
        {
          kind: 'paragraph',
          text: 'Check exactly what your tier includes before you pay more. The music is the same for everyone.',
        },
      ],
    },
    {
      heading: 'Tiers, presales and payment plans',
      blocks: [
        {
          kind: 'list',
          items: [
            '"Tier 1, 2, 3" are price steps. When one tier sells out, the next one costs more. It\'s the same ticket.',
            'Presales come through newsletters, loyalty programs or card partners.',
            'Some events open a waitlist when tickets sell out.',
            'Many festivals offer payment plans. Read the terms before you sign up, and know what happens if a payment fails.',
          ],
        },
      ],
    },
    {
      heading: 'Day passes, weekend passes and add-ons',
      blocks: [
        {
          kind: 'list',
          items: [
            "A multi-day pass usually scans once per day. You can't share it with a friend on a different day.",
            'Add-ons are sold separately: early entry, camping, parking, shuttles and lockers.',
            'A camping pass is not admission. You need a festival ticket too.',
          ],
        },
      ],
    },
    {
      heading: 'How your ticket shows up',
      blocks: [
        {
          kind: 'list',
          items: [
            'Physical wristbands, often with a chip inside, are usually mailed a few weeks before the event.',
            "Will call means picking up at the box office. Bring ID, usually the buyer's.",
            'Some app tickets only show the QR code shortly before doors.',
            "On some apps, a ticket can't be transferred once it's activated.",
            "Many mobile tickets won't scan from a screenshot. Open them in the official app or your phone's wallet.",
            'Some PDF or QR passes, often for add-ons like parking, are fine to screenshot in case signal is bad. The event will usually say so.',
            "Add your tickets to your phone's wallet before you lose signal.",
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          text: 'QR code not showing yet? Some apps only activate tickets close to doors. Use the same account and phone you bought with.',
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "A screenshot of an app ticket may not scan. Open the ticket in the app or your phone's wallet before you lose signal.",
        },
      ],
    },
    {
      heading: 'Fees and the total price',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Compare total prices, not the first number you see.',
        },
        {
          kind: 'paragraph',
          text: 'Since May 12, 2025, a Federal Trade Commission rule has required sellers of live-event tickets to include all mandatory fees in the price they advertise. Taxes, delivery and optional extras like parking can still be added at checkout.',
        },
      ],
    },
    {
      heading: 'Transfers',
      blocks: [
        {
          kind: 'list',
          items: [
            "Use the official platform's transfer feature only. Some tickets can't be transferred at all.",
            'A physical wristband changes hands when you hand over the band.',
            "Once a wristband is registered, it's tied to that person.",
          ],
        },
        {
          kind: 'paragraph',
          text: 'Transfer and refund rules depend on the event, the platform and sometimes the state. Check before you buy or sell.',
        },
      ],
    },
  ],
  sources: [
    {
      label:
        'Federal Trade Commission: Rule on Unfair or Deceptive Fees, frequently asked questions',
      url: 'https://www.ftc.gov/business-guidance/resources/rule-unfair-or-deceptive-fees-frequently-asked-questions',
    },
  ],
  related: ['buying-tickets-safely', 'age-and-id', 'your-first-festival', 'entry-and-security'],
};
