import type { Guide } from './types';

export const yourFirstFestival: Guide = {
  slug: 'your-first-festival',
  title: 'Your first festival',
  summary: 'What changes over a whole weekend: wristbands, cashless pay, camping and pacing.',
  category: 'before',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'A weekend, not a night',
      blocks: [
        {
          kind: 'paragraph',
          text: "A festival is more like a trip than a night out. You'll walk a lot, stay up late, and do it again the next day. Pace the first day so you still have energy for the last.",
        },
        {
          kind: 'list',
          items: [
            "Rest during the day, even if it's only an hour in the shade.",
            "Pick a few sets you really want to see and let the rest happen. You can't see everything, and that's fine.",
            'Expect hot days and cold nights, and pack for both.',
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          text: 'Most festivals send a final info email a few days before the event. Read it. It beats anything you read months earlier.',
        },
      ],
    },
    {
      heading: 'Wristbands and passes',
      blocks: [
        {
          kind: 'list',
          items: [
            'Physical wristbands are often mailed a few weeks before the event. Double-check your shipping address when you buy.',
            "If you're picking up at the box office or will call, bring your ID. It can be off-site, so check the address.",
            'Register your wristband online if the event asks you to.',
            'Wear it on your wrist. A band carried on a lanyard or key ring can be refused at the gate.',
            "Camping, parking, early entry, shuttles and lockers are often separate passes. A camping pass on its own doesn't get you into the festival.",
            "Some events won't accept a QR code from an email in place of the physical band.",
          ],
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "Don't pull your wristband tight until you're ready to wear it all weekend. Most can't be loosened once tightened, and a replacement usually costs a fee.",
        },
      ],
    },
    {
      heading: 'Paying on site',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Many festivals are cashless. You pay by card, by phone, or with a wristband linked to your card.',
        },
        {
          kind: 'list',
          items: [
            'Set up any wristband payment before you go, while you have good signal.',
            'Some events have top-up stations where you can load cash onto your band.',
            'If your band holds a balance, find out if you can get unused money back, and do it before you leave.',
          ],
        },
      ],
    },
    {
      heading: 'Your phone will struggle',
      blocks: [
        {
          kind: 'paragraph',
          text: "When thousands of people are in one place, mobile networks slow down or stop working. Plan as if your phone won't have signal.",
        },
        {
          kind: 'list',
          items: [
            'Save maps and schedules offline before you arrive.',
            'Save any passes the event says you can screenshot.',
            "Many app tickets won't scan from a screenshot. Open the ticket in its app or add it to your phone's wallet while you still have signal. Ticket types explained has more on this.",
            'Bring a charged power bank. Charging stations and lockers are often paid.',
          ],
        },
      ],
    },
    {
      heading: 'Weather',
      blocks: [
        {
          kind: 'list',
          items: [
            'Many festivals say they run "rain or shine". Check the terms so you know what happens if weather stops the show.',
            'Pack rain gear and a warm layer for the night.',
            'Some sites get dusty. Check the event page for what it suggests packing.',
          ],
        },
        {
          kind: 'paragraph',
          text: 'What to wear and bring has the full packing list.',
        },
      ],
    },
    {
      heading: 'Camping basics',
      blocks: [
        {
          kind: 'paragraph',
          text: "Camping rules vary a lot, so read this event's camping page before you pack. Some general tips:",
        },
        {
          kind: 'list',
          items: [
            "Arrive together if you want to camp together. Saving spots for friends usually isn't allowed.",
            'Set up your sleeping space and shade first. Tents heat up fast once the sun is up.',
            "Some events don't allow sleeping in cars at all.",
            "Mark your campsite with a flag or something easy to spot, and drop a pin on your phone's map.",
            'Bring as few valuables as you can, or use a locker.',
            'Say hi to your neighbors, follow the sound rules, and leave your site as clean as you found it.',
          ],
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "Never run a car engine to charge your phone, cool off or sleep while parked. Exhaust contains carbon monoxide, a gas with no smell or color, and it builds up where fresh air can't get in.",
        },
      ],
    },
    {
      heading: 'Food and supplies',
      blocks: [
        {
          kind: 'list',
          items: [
            'Eat real meals, not just snacks.',
            'Keep some shelf-stable food at camp in case vendors close for weather.',
            'There may be an on-site store, but expect higher prices.',
          ],
        },
      ],
    },
    {
      heading: 'If you have access needs',
      blocks: [
        {
          kind: 'paragraph',
          text: "If you use a mobility aid, have a medical device, need a specific diet, or need another accommodation, contact the event's access or accessibility team well before the date. Ask about anything you'll need, like accessible viewing, camping or parking.",
        },
      ],
    },
    {
      heading: 'Leaving',
      blocks: [
        {
          kind: 'list',
          items: [
            "Pick a departure time, and pack up what you can before the last night so you're not doing it all tired in the dark.",
            'Exit traffic can take hours.',
            'Whoever drives needs to be rested and sober. Getting there and home explains why being tired is risky too.',
          ],
        },
      ],
    },
  ],
  sources: [
    {
      label: 'MedlinePlus (NIH): Carbon monoxide poisoning',
      url: 'https://medlineplus.gov/carbonmonoxidepoisoning.html',
    },
  ],
  related: [
    'your-first-rave',
    'what-to-wear-and-bring',
    'entry-and-security',
    'ticket-types-explained',
    'heat-water-and-breaks',
    'getting-there-and-home',
  ],
};
