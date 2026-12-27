import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { TimeField } from './time-field';

afterEach(cleanup);

function Harness({ start = '09:30' }) {
  const [value, setValue] = useState(start);
  return (
    <TimeField
      id="t"
      label="Test"
      value={value}
      onChange={setValue}
      onNow={() => setValue('14:07')}
    />
  );
}
const box = () => document.getElementById('t') as HTMLInputElement;

describe('TimeField', () => {
  it('shows the value in a time input', () => {
    render(<Harness />);
    expect(box().type).toBe('time');
    expect(box().value).toBe('09:30');
  });

  it('sets the exact time with Now', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Set Test to now' }));
    expect(box().value).toBe('14:07');
  });
});
