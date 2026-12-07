import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import GuidePage from './GuidePage';

vi.mock('../content/guides', async () => {
  const { FIXTURE_GUIDES } = await import('../content/guides/guides.fixtures');
  const actual = await vi.importActual<typeof import('../content/guides')>('../content/guides');
  return {
    GUIDES: FIXTURE_GUIDES,
    getGuide: (slug: string) => FIXTURE_GUIDES.find((guide) => guide.slug === slug),
    guidesByCategory: () => actual.guidesByCategory(FIXTURE_GUIDES),
  };
});

function renderGuide(slug: string) {
  render(
    <MemoryRouter initialEntries={[`/guides/${slug}`]}>
      <Routes>
        <Route path="/guides/:slug" element={<GuidePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('GuidePage', () => {
  it('renders the article structure for a general guide', () => {
    renderGuide('entry-and-security');
    expect(screen.getByRole('article')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Fixture: getting in' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Last reviewed November 1, 2026')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Fixture section heading' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Fixture paragraph text.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(
      expect.arrayContaining(['Fixture item one', 'Fixture item two']),
    );
  });

  it('renders callouts as notes with a text prefix', () => {
    renderGuide('entry-and-security');
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('Caution: Fixture caution text.');
  });

  it('does not show the safety disclaimer on a general guide', () => {
    renderGuide('entry-and-security');
    expect(screen.queryByText(/not medical advice/)).not.toBeInTheDocument();
  });

  it('shows the safety disclaimer on a safety guide', () => {
    renderGuide('fixture-safety');
    expect(screen.getByRole('note')).toHaveTextContent(/not medical advice.*911/);
  });

  it('lists sources as an ordered list of external links', () => {
    renderGuide('entry-and-security');
    const sources = screen.getByRole('heading', { name: 'Sources' }).parentElement!;
    const link = within(within(sources).getByRole('list')).getByRole('link', {
      name: 'Fixture source',
    });
    expect(link).toHaveAttribute('href', 'https://example.com/source');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('links related guides and the breadcrumb', () => {
    renderGuide('entry-and-security');
    expect(
      within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('link', {
        name: 'Guides',
      }),
    ).toHaveAttribute('href', '/guides');
    expect(screen.getByRole('link', { name: 'Fixture: a safety guide' })).toHaveAttribute(
      'href',
      '/guides/fixture-safety',
    );
  });

  it('sets the document title', () => {
    renderGuide('entry-and-security');
    expect(document.title).toBe('Fixture: getting in - The Drop');
  });

  it('renders NotFound for an unknown slug', () => {
    renderGuide('nope');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
  });
});
