import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import type { EventDetail as EventDetailData } from '@the-drop/types';
import type { Guide } from '../content/guides/types';
import { apiClient, sessionClient } from '../services/api';
import { endLocalSession } from '../services/token-store';
import { AuthProvider } from '../store/auth';
import EventDetail from './EventDetail';

const registry = vi.hoisted(() => ({ guides: [] as Guide[] }));

vi.mock('../content/guides', () => ({
  get GUIDES() {
    return registry.guides;
  },
  getGuide: (slug: string) => registry.guides.find((guide) => guide.slug === slug),
}));

function guide(slug: string, title: string): Guide {
  return {
    slug,
    title,
    summary: 'Summary',
    category: 'before',
    sensitivity: 'general',
    lastReviewed: '2026-11-01',
    sections: [{ heading: 'Heading', blocks: [{ kind: 'paragraph', text: 'Text' }] }],
    sources: [],
  };
}

// 2027-01-02T04:00Z is Fri Jan 1, 8:00 PM in Los Angeles (a different calendar
// day than UTC), and doors are venue-local.
const BASE_EVENT: EventDetailData = {
  id: 'e1',
  title: 'Winter Warehouse',
  slug: 'winter-warehouse',
  description: null,
  imageUrl: null,
  startsAt: '2027-01-02T04:00:00.000Z',
  endsAt: null,
  timezone: 'America/Los_Angeles',
  venue: null,
  artists: [],
  genres: [],
  ticketLinks: [],
  sources: [],
  status: 'PUBLISHED',
  ageRestriction: '21+',
  doorTime: '21:00:00',
  reentryPolicy: null,
  bagPolicy: 'No bags except clear bags under 12 in',
  prohibitedItems: null,
  dressCode: null,
  minPriceCents: null,
  artistCount: 0,
  confidence: 'COMMUNITY',
  primarySource: 'COMMUNITY',
  lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  userState: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('EventDetail', () => {
  let apiMock: MockAdapter;
  let refreshMock: MockAdapter;

  beforeEach(() => {
    registry.guides = [];
    endLocalSession();
    refreshMock = new MockAdapter(sessionClient);
    refreshMock.onPost('/auth/refresh').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'no session' },
    });
    apiMock = new MockAdapter(apiClient);
    apiMock.onGet('/events/e1/similar').reply(200, { data: [] });
  });

  afterEach(() => {
    apiMock.restore();
    refreshMock.restore();
  });

  async function renderEvent(overrides: Partial<EventDetailData> = {}) {
    apiMock.onGet('/events/winter-warehouse').reply(200, { data: { ...BASE_EVENT, ...overrides } });
    render(
      <MemoryRouter initialEntries={['/events/winter-warehouse']}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AuthProvider>
            <Routes>
              <Route path="/events/:slug" element={<EventDetail />} />
            </Routes>
          </AuthProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Winter Warehouse' });
  }

  function card() {
    return screen.getByRole('region', { name: 'Know before you go' });
  }

  it('renders the card heading and the facts as a description list', async () => {
    await renderEvent();
    const facts = within(card()).getByRole('heading', {
      level: 3,
      name: 'This event',
    }).parentElement!;
    const terms = within(facts)
      .getAllByRole('term')
      .map((term) => term.textContent);
    expect(terms).toEqual(['Age', 'Door time', 'Bag policy']);
    const definitions = within(facts)
      .getAllByRole('definition')
      .map((definition) => definition.textContent);
    expect(definitions).toEqual(['21+', '9:00 PM', 'No bags except clear bags under 12 in']);
  });

  it('formats door time in key info with the same helper', async () => {
    await renderEvent();
    expect(screen.getAllByText('9:00 PM')).toHaveLength(2);
    expect(screen.queryByText('21:00')).not.toBeInTheDocument();
    expect(screen.getByText(/Jan 1, 2027/)).toBeInTheDocument();
  });

  it('lists unlisted fields on one line', async () => {
    await renderEvent();
    expect(
      within(card()).getByText(
        'Not listed for this event: re-entry, prohibited items, dress code. Check the official event page or ticket page before you go, or ask the venue.',
      ),
    ).toBeInTheDocument();
  });

  it('removes the old policy sections', async () => {
    await renderEvent({ reentryPolicy: 'No re-entry', dressCode: 'Comfy shoes' });
    for (const name of ['Re-entry Policy', 'Bag Policy', 'Prohibited Items', 'Dress Code']) {
      expect(screen.queryByRole('heading', { level: 2, name })).not.toBeInTheDocument();
    }
    expect(within(card()).getByText('No re-entry')).toBeInTheDocument();
  });

  it('still renders the card with one message when nothing is listed', async () => {
    await renderEvent({ ageRestriction: null, doorTime: null, bagPolicy: null });
    expect(
      within(card()).getByText(
        /Nothing is listed for this event yet\. Before you go, check the official event page or ticket page for: age, door time, re-entry, bag policy, prohibited items, dress code\. If it isn't there, ask the venue\./,
      ),
    ).toBeInTheDocument();
    expect(within(card()).queryByRole('term')).not.toBeInTheDocument();
  });

  it("labels the venue's usual age when the event has none", async () => {
    await renderEvent({
      ageRestriction: null,
      venue: {
        id: 'v1',
        name: 'The Warehouse',
        slug: 'the-warehouse',
        city: 'Oakland',
        state: 'CA',
        address: null,
        latitude: null,
        longitude: null,
        capacity: null,
        typicalAgeRestriction: '18+',
      },
    });
    expect(
      within(card()).getByText('Not listed for this event. The Warehouse is usually 18+.'),
    ).toBeInTheDocument();
  });

  it('never claims verification or shows lastVerifiedAt', async () => {
    await renderEvent();
    expect(within(card()).queryByText(/verified/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/2026-12-01|Dec 1/)).not.toBeInTheDocument();
  });

  it('is absent when cancelled', async () => {
    await renderEvent({ status: 'CANCELLED' });
    expect(screen.queryByRole('region', { name: 'Know before you go' })).not.toBeInTheDocument();
  });

  it('stays when postponed', async () => {
    await renderEvent({ status: 'POSTPONED' });
    expect(card()).toBeInTheDocument();
  });

  describe('with an empty guide registry', () => {
    it('omits the "New to this?" region and any link to /guides', async () => {
      await renderEvent();
      expect(
        within(card()).queryByRole('heading', { level: 3, name: 'New to this?' }),
      ).not.toBeInTheDocument();
      expect(within(card()).queryByRole('link')).not.toBeInTheDocument();
    });
  });

  describe('with guides in the registry', () => {
    it('links only guides that exist, plus the index', async () => {
      registry.guides = [guide('entry-and-security', 'How bag policies work')];
      await renderEvent();
      const region = within(card()).getByRole('heading', {
        level: 3,
        name: 'New to this?',
      }).parentElement!;
      expect(within(region).getByRole('link', { name: 'How bag policies work' })).toHaveAttribute(
        'href',
        '/guides/entry-and-security',
      );
      expect(within(region).getByRole('link', { name: 'Read the guides' })).toHaveAttribute(
        'href',
        '/guides',
      );
      // age-and-id and your-first-rave are not in the registry.
      expect(within(region).getAllByRole('link')).toHaveLength(2);
    });

    it('lists a guide once even when several rows point at it', async () => {
      registry.guides = [guide('entry-and-security', 'How bag policies work')];
      await renderEvent({ reentryPolicy: 'No re-entry', prohibitedItems: 'Glass' });
      expect(within(card()).getAllByRole('link', { name: 'How bag policies work' })).toHaveLength(
        1,
      );
    });

    it('links every field guide for an event with nothing listed', async () => {
      registry.guides = [
        guide('age-and-id', 'Age and ID'),
        guide('your-first-rave', 'Your first rave'),
        guide('entry-and-security', 'Entry and security'),
        guide('what-to-wear-and-bring', 'What to wear'),
      ];
      await renderEvent({
        ageRestriction: null,
        doorTime: null,
        reentryPolicy: null,
        bagPolicy: null,
        prohibitedItems: null,
        dressCode: null,
        venue: null,
      });
      expect(
        within(card())
          .getAllByRole('link')
          .map((link) => link.getAttribute('href')),
      ).toEqual([
        '/guides/age-and-id',
        '/guides/your-first-rave',
        '/guides/entry-and-security',
        '/guides/what-to-wear-and-bring',
        '/guides',
      ]);
    });

    it('still links the index when no field guide exists', async () => {
      registry.guides = [guide('rave-glossary', 'Glossary')];
      await renderEvent();
      expect(
        within(card())
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['Read the guides']);
    });
  });
});
