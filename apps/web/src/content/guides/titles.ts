/** Slug to title for every guide, in registry order. The event card imports only this, so the
 * guide text stays out of the main bundle and loads with the /guides pages.
 * guides.test.ts checks that it matches the registry. */
export const GUIDE_TITLES: Readonly<Record<string, string>> = {
  'your-first-rave': 'Your first rave',
  'your-first-festival': 'Your first festival',
  'what-to-wear-and-bring': 'What to wear and bring',
  'age-and-id': 'Age limits and ID',
  'entry-and-security': 'Getting in: bags, searches and re-entry',
  'ticket-types-explained': 'Ticket types explained',
  'buying-tickets-safely': 'Buying tickets safely',
  'rave-etiquette': 'Rave etiquette',
  'heat-water-and-breaks': 'Heat, water and breaks',
  'staying-together': 'Staying together and finding help',
  'getting-there-and-home': 'Getting there and home',
  'rave-glossary': 'Rave glossary',
};
