import { expect, it } from 'vitest';
import { ordinal } from '../../src/integration/office/pdf-lists';

it('numbers list items as the browser does', () => {
  const shown = (type: string, ...values: number[]) => values.map(value => ordinal(type, value));
  expect(shown('decimal', 1, 12, 0, -3)).toEqual(['1', '12', '0', '-3']);
  expect(shown('lower-alpha', 1, 26, 27, 52, 53, 702, 703, 0)).toEqual(['a', 'z', 'aa', 'az', 'ba', 'zz', 'aaa', '0']);
  expect(shown('upper-alpha', 28)).toEqual(['AB']);
  expect(shown('lower-roman', 4, 9, 14, 40, 90, 1998, 3999, 4000, 0)).toEqual(['iv', 'ix', 'xiv', 'xl', 'xc', 'mcmxcviii', 'mmmcmxcix', '4000', '0']);
});
