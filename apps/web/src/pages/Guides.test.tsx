import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { guidesByCategory } from '../content/guides';
import Guides from './Guides';

vi.mock('../content/guides', async () => {
  const { FIXTURE_GUIDES } = await import('../content/guides/guides.fixtures');
  const actual = await vi.importActual<typeof import('../content/guides')>('../content/guides');
  return {
    GUIDES: FIXTURE_GUIDES,
    getGuide: (slug: string) => FIXTURE_GUIDES.find((guide) => guide.slug === slug),
    guidesByCategory: vi.fn(() => actual.guidesByCategory(FIXTURE_GUIDES)),
  };
});

function renderGuides() {
  render(
    <MemoryRouter>
      <Guides />
    </MemoryRouter>,
  );
}

describe('Guides index', () => {
  it('renders one h1 and an h2 per non-empty category', () => {
    renderGuides();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Guides' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Before you go' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'At the event' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tickets' })).not.toBeInTheDocument();
  });

  it('lists each guide as a link with its summary', () => {
    renderGuides();
    const [beforeList, eventList, ...rest] = screen.getAllByRole('list') as [
      HTMLElement,
      HTMLElement,
      ...HTMLElement[],
    ];
    expect(rest).toHaveLength(0);

    const link = within(beforeList).getByRole('link', { name: 'Fixture: getting in' });
    expect(link).toHaveAttribute('href', '/guides/entry-and-security');
    expect(within(beforeList).getByText('Fixture summary for entry.')).toBeInTheDocument();
    expect(
      within(eventList).getByRole('link', { name: 'Fixture: a safety guide' }),
    ).toHaveAttribute('href', '/guides/fixture-safety');
  });

  it('sets the document title', () => {
    renderGuides();
    expect(document.title).toBe('Guides - The Drop');
  });

  it('shows an empty state, not bare headings, when there are no guides', () => {
    vi.mocked(guidesByCategory).mockReturnValueOnce([]);
    renderGuides();
    expect(screen.getByText('Guides are coming soon')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });
});
