import type { Guide } from './types';

export const raveEtiquette: Guide = {
  slug: 'rave-etiquette',
  title: 'Rave etiquette',
  summary: 'How to share a dance floor: space, consent, phones, staff and PLUR.',
  category: 'at-the-event',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'PLUR in practice',
      blocks: [
        {
          kind: 'paragraph',
          text: "PLUR stands for peace, love, unity, respect. Some people add a second R for responsibility. In practice it's simple: be kind, help people out, and don't wreck someone else's night.",
        },
      ],
    },
    {
      heading: 'Space on the dance floor',
      blocks: [
        {
          kind: 'list',
          items: [
            'Say "excuse me" when you need to get through.',
            "Don't shove your way to the front, and don't push in a crowd.",
            'Give dancers room to move.',
            'Some events ban moshing and crowd-surfing.',
            "If you carry a totem, think about the people behind you, and follow the event's size rules.",
            'Flow toys need space. Find an open spot before you start spinning.',
          ],
        },
        {
          kind: 'paragraph',
          text: "The rail is the barrier at the front of the stage. People often wait a long time for a spot there, so don't squeeze in front of them.",
        },
      ],
    },
    {
      heading: 'Consent',
      blocks: [
        {
          kind: 'list',
          items: [
            'Ask before you touch someone, dance close, hug them or take their photo.',
            '"No" means no. So does no answer.',
            'If someone looks uncomfortable, or you see someone being bothered, tell staff or security.',
          ],
        },
        { kind: 'callout', tone: 'info', text: 'Ask first: before a hug, a dance or a photo.' },
        {
          kind: 'paragraph',
          text: 'Many events have a zero-tolerance policy for harassment.',
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "If someone's bothering you or a friend, go to security or any staff member. You don't have to handle it alone.",
        },
      ],
    },
    {
      heading: 'Phones and photos',
      blocks: [
        {
          kind: 'list',
          items: [
            'Film a moment, not the whole set. The people behind you came to see the stage, not your screen.',
            'Turn your screen brightness down.',
            'Ask before you photograph or film strangers.',
          ],
        },
      ],
    },
    {
      heading: 'Staff, security and medical teams',
      blocks: [
        {
          kind: 'list',
          items: [
            'Be patient at the door, and follow staff instructions.',
            'In an emergency, follow the official messages on the screens, the PA system or the event app.',
            "If someone needs help, find a staff member. That's what they're there for.",
          ],
        },
      ],
    },
    {
      heading: 'Shared spaces',
      blocks: [
        {
          kind: 'list',
          items: [
            'Put your trash in a bin.',
            "Don't climb art or installations.",
            'Keep bathrooms and smoking areas usable for the next person.',
            'At camp, keep your speaker down near your neighbors.',
            'Leave no trace: take everything you brought with you when you go.',
          ],
        },
      ],
    },
    {
      heading: 'Kandi and the culture',
      blocks: [
        {
          kind: 'paragraph',
          text: "Kandi are beaded bracelets some ravers make and trade. Trading is optional, and nobody expects you to have any. If you'd like to trade, ask first.",
        },
        {
          kind: 'paragraph',
          text: 'Newcomers are welcome. Everyone had a first rave.',
        },
      ],
    },
  ],
  sources: [],
  related: ['staying-together', 'your-first-rave', 'rave-glossary'],
};
