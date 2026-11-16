import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { NotificationDropdown } from './NotificationDropdown';

vi.mock('../../hooks/useNotifications', () => ({
  useNotifications: () => ({
    notifications: [
      {
        id: 'n1',
        type: 'REPORT_REVIEWED',
        title: 'Thanks for your report',
        body: null,
        data: { reportId: 'r1', eventId: 'e1' },
        readAt: '2026-11-01T00:00:00Z',
        createdAt: '2026-11-01T00:00:00Z',
      },
      {
        id: 'n2',
        type: 'EVENT_CANCELLED',
        title: 'Show was cancelled',
        body: null,
        data: { eventId: 'e2' },
        readAt: '2026-11-01T00:00:00Z',
        createdAt: '2026-11-01T00:00:00Z',
      },
    ],
    isLoading: false,
    isError: false,
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
    markRead: vi.fn(),
    markAllRead: vi.fn(),
  }),
}));

function Probe() {
  return <div data-testid="location">{useLocation().pathname}</div>;
}

function renderDropdown() {
  render(
    <MemoryRouter initialEntries={['/notifications']}>
      <Routes>
        <Route path="/notifications" element={<NotificationDropdown onClose={vi.fn()} />} />
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('NotificationDropdown row click', () => {
  it('sends REPORT_REVIEWED to /my-reports', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Thanks for your report'));
    expect(screen.getByTestId('location').textContent).toBe('/my-reports');
  });

  it('sends EVENT_CANCELLED to its event', () => {
    renderDropdown();
    fireEvent.click(screen.getByText('Show was cancelled'));
    expect(screen.getByTestId('location').textContent).toBe('/events/e2');
  });
});
