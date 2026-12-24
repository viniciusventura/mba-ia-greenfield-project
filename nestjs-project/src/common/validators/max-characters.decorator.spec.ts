import { validateSync } from 'class-validator';
import { MaxCharacters } from './max-characters.decorator';

class Example {
  @MaxCharacters(3)
  text: unknown;
}

function errorsOf(text: unknown): string[] {
  const example = Object.assign(new Example(), { text });
  return validateSync(example).flatMap(({ constraints }) =>
    Object.values(constraints ?? {}),
  );
}

describe('MaxCharacters', () => {
  it.each([
    ['a text at the limit', 'abc'],
    ['emojis that count as one character each', '😀😀😀'],
  ])('should accept %s', (_case, text) => {
    expect(errorsOf(text)).toEqual([]);
  });

  it.each([
    ['a longer text', 'abcd'],
    // Seen as 2 characters, but stored as 4.
    ['emojis with invisible characters', '❤️❤️'],
    ['what is not a text', 3],
  ])('should refuse %s', (_case, text) => {
    expect(errorsOf(text)).toEqual([
      'text must be shorter than or equal to 3 characters',
    ]);
  });
});
