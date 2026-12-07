import type { Guide } from './types';

export const ageAndId: Guide = {
  slug: 'age-and-id',
  title: 'Age limits and ID',
  summary: 'Who can get in, which IDs work, and what gets people turned away at the door.',
  category: 'before',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Age limits',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Most events fall into one of three groups: all ages, 18+ or 21+.',
        },
        {
          kind: 'list',
          items: [
            "Most club nights are 21+, usually because of the venue's alcohol license.",
            'Many raves and festivals are 18+, often with a separate wristband or stamp for people 21 and over who want to drink.',
            'VIP areas can be 21+ even when the event is 18+.',
            "Being under the age limit with a parent usually won't get you in. All-ages events are the exception.",
            "Buy a ticket that matches your age. If you're under 21 and buy a 21+ ticket, like some VIP tickets, you may not get in, and you may not get a refund.",
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          text: 'Age limits apply on the day of the event, not the day you buy.',
        },
        {
          kind: 'paragraph',
          text: 'The drinking age is 21 everywhere in the US, including at 18+ events.',
        },
      ],
    },
    {
      heading: 'IDs that usually work',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Bring a physical, current, government-issued photo ID that shows your date of birth. For most people that means one of these:',
        },
        { kind: 'list', items: ["A driver's license or state ID card", 'A passport'] },
        {
          kind: 'paragraph',
          text: 'Some events also accept a passport card, a military ID or a tribal ID. If your license is from another country, you may need your passport too.',
        },
      ],
    },
    {
      heading: 'IDs that often get turned away',
      blocks: [
        {
          kind: 'list',
          items: [
            'Digital or phone IDs',
            'A photo or photocopy of your ID',
            'Expired IDs',
            'School IDs',
            'A paper temporary license on its own',
            'Consular IDs, at some venues',
            'IDs that are punched or damaged',
            "Out-of-state IDs that a club can't check",
          ],
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "Bring your physical ID even if your phone has a digital one. Many events don't accept phone IDs.",
        },
        {
          kind: 'paragraph',
          text: "Got a vertical license because you were under 21 when it was issued? Policies on those differ, so check the event's ID rules or ask the venue.",
        },
        {
          kind: 'paragraph',
          text: "Don't use a fake ID or someone else's. You can be turned away, and the penalties vary by state.",
        },
      ],
    },
    {
      heading: 'Lost or expired ID',
      blocks: [
        {
          kind: 'paragraph',
          text: 'If your ID is lost or expired, sort it out before the event, not at the door.',
        },
        {
          kind: 'list',
          items: [
            'A valid passport usually works.',
            'Some events accept renewal paperwork together with your old ID or a passport.',
            "Contact the event before the date and ask what they'll accept. Don't assume.",
          ],
        },
      ],
    },
    {
      heading: 'Your ID inside',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Keep your ID on you all night. You may need it to get a 21+ wristband, to buy a drink, to get back in, and to pick up tickets at will call. Carry it somewhere secure, like a zipped pocket.',
        },
        {
          kind: 'paragraph',
          text: 'Will call usually needs the ID of the person who bought the tickets.',
        },
      ],
    },
    {
      heading: "When the age isn't listed",
      blocks: [
        {
          kind: 'paragraph',
          text: 'If an event page on The Drop says the age is "Not listed", it may show the venue\'s usual age limit instead. That tells you what the venue normally does, not this event\'s rule. Check the ticket page or ask the venue to be sure.',
        },
      ],
    },
  ],
  sources: [],
  related: ['entry-and-security', 'ticket-types-explained', 'your-first-rave'],
};
