import type { Guide } from './types';

export const whatToWearAndBring: Guide = {
  slug: 'what-to-wear-and-bring',
  title: 'What to wear and bring',
  summary: 'Outfits that last all night, what to pack, and why earplugs belong on the list.',
  category: 'before',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Dress codes',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Many clubs have a dress code, and the door staff decide who meets it. Things some clubs turn away:',
        },
        {
          kind: 'list',
          items: ['Athletic wear', 'Sandals or flip-flops', 'Shorts', 'Tank tops', 'Baseball caps'],
        },
        {
          kind: 'paragraph',
          text: 'Festivals rarely have a dress code. Some do ban costumes that look like police, security or medical uniforms, clothes with offensive slogans, and metal chains or studs.',
        },
        {
          kind: 'paragraph',
          text: "If this event's listing shows a dress code, that's the rule for the night. Follow it as written.",
        },
      ],
    },
    {
      heading: 'Rave outfits that last all night',
      blocks: [
        {
          kind: 'paragraph',
          text: "Wear what makes you feel good. Glitter, color, costumes and plain black all fit in. Just put comfort first, because you'll be on your feet for hours.",
        },
        {
          kind: 'list',
          items: [
            "Wear closed-toe shoes you've already broken in. A dance floor is no place to test new shoes, and heels get painful fast.",
            'Bring a layer for later. Nights get cooler, and you may wait outside for your ride.',
            'Heavy costumes, furs and lots of layers trap heat. Wearing too much clothing raises the risk of overheating, so keep it light when it will be hot.',
            'At festivals, some people bring one outfit for the day and another for the night.',
          ],
        },
      ],
    },
    {
      heading: 'What to pack',
      blocks: [
        { kind: 'paragraph', text: 'Must have:' },
        {
          kind: 'list',
          items: [
            'Physical photo ID',
            'Your ticket or wristband',
            "Your phone, plus a charged power bank (check that it's allowed)",
            'A payment card or phone pay',
            'Earplugs',
            "A bag that fits the event's rules, or no bag at all",
          ],
        },
        { kind: 'paragraph', text: 'Good to have:' },
        {
          kind: 'list',
          items: [
            'Sealed lip balm',
            'Lotion or stick sunscreen, not spray',
            'A hat and sunglasses for daytime events',
            'An empty refillable bottle or hydration pack, if the event allows one',
            'A light layer',
            'Any prescription medicine you need, in its original labeled container',
          ],
        },
        { kind: 'paragraph', text: 'Leave at home:' },
        {
          kind: 'list',
          items: [
            "Anything on the event's banned list",
            'Aerosols',
            'Glass',
            "Valuables you can't afford to lose",
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          text: 'Spray sunscreen and spray deodorant are banned at many events. Bring lotion or stick versions instead.',
        },
      ],
    },
    {
      heading: 'Protect your hearing',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Concerts typically run around 94 to 110 decibels. Long or repeated exposure to sound at 85 decibels or more can cause permanent hearing loss, and the louder it is, the faster damage can happen.',
        },
        {
          kind: 'paragraph',
          text: 'The damage builds up without any pain. Ringing in your ears (tinnitus) or muffled hearing afterward is a warning sign. Hearing that seems to come back after 16 to 48 hours can still have lasting damage.',
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: 'Ringing ears after a night out means your ears took a hit. Hearing that seems back to normal can still be damaged.',
        },
        { kind: 'paragraph', text: 'What helps:' },
        {
          kind: 'list',
          items: [
            'Wear earplugs.',
            "Don't stand right next to the speakers.",
            'Take quiet breaks away from the dance floor.',
          ],
        },
        {
          kind: 'paragraph',
          text: 'Cheap foam earplugs work. There are also reusable earplugs made for concerts, which lower the volume while keeping the music clear. Some events hand out or sell earplugs, but bring your own anyway.',
        },
      ],
    },
    {
      heading: 'Check before you pack',
      blocks: [
        {
          kind: 'paragraph',
          text: "Bag sizes, sealed-item rules and banned items vary from event to event, and they change from year to year. Check this event's listing and its official page before you pack. Getting in: bags, searches and re-entry explains the common rule types.",
        },
      ],
    },
  ],
  sources: [
    {
      label: 'NIDCD (NIH): Noise-induced hearing loss',
      url: 'https://www.nidcd.nih.gov/health/noise-induced-hearing-loss',
    },
    {
      label: 'MedlinePlus (NIH): Heat emergencies',
      url: 'https://medlineplus.gov/ency/article/000056.htm',
    },
  ],
  related: [
    'entry-and-security',
    'your-first-rave',
    'your-first-festival',
    'heat-water-and-breaks',
  ],
};
