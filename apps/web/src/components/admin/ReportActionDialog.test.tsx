import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ReportActionDialog } from './ReportActionDialog';

function renderDialog(errorMessage: string | null = null) {
  const onSubmit = vi.fn();
  render(
    <ReportActionDialog
      title="Resolve"
      message="m"
      confirmLabel="Go"
      isSubmitting={false}
      errorMessage={errorMessage}
      onSubmit={onSubmit}
      onCancel={() => undefined}
    />,
  );
  return onSubmit;
}

describe('ReportActionDialog', () => {
  it('ties the note to its counter, and to the problem and server error when they show', () => {
    renderDialog('server said no');
    const note = screen.getByLabelText(/Note/);
    expect(note.getAttribute('aria-describedby')).toBe(
      'report-action-note-counter report-action-error',
    );
    expect(document.getElementById('report-action-note-counter')).toHaveTextContent('0/2000');
    expect(document.getElementById('report-action-error')).toHaveTextContent('server said no');

    fireEvent.change(note, { target: { value: 'a'.repeat(2001) } });

    expect(note.getAttribute('aria-describedby')).toBe(
      'report-action-note-counter report-action-note-problem report-action-error',
    );
    expect(note).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById('report-action-note-problem')).toHaveTextContent(/too long/);
  });

  it('describes the note by its counter alone when nothing is wrong', () => {
    renderDialog();
    const note = screen.getByLabelText(/Note/);
    expect(note.getAttribute('aria-describedby')).toBe('report-action-note-counter');
    expect(note).toHaveAttribute('aria-invalid', 'false');
  });

  it('sends the trimmed note, and nothing while the note is invalid', () => {
    const onSubmit = renderDialog();
    fireEvent.change(screen.getByLabelText(/Note/), {
      target: { value: `a${String.fromCharCode(0)}` },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: '  ok  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(onSubmit).toHaveBeenCalledWith({ note: 'ok', resolution: undefined });
  });
});
