import { ValidateBy, buildMessage } from 'class-validator';

/**
 * Counts characters as PostgreSQL does. `MaxLength` ignores the invisible
 * characters of an emoji such as "❤️", so it lets through texts that do not fit
 * the column.
 */
export function MaxCharacters(max: number): PropertyDecorator {
  return ValidateBy({
    name: 'maxCharacters',
    constraints: [max],
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && Array.from(value).length <= max,
      defaultMessage: buildMessage(
        (prefix) =>
          `${prefix}$property must be shorter than or equal to $constraint1 characters`,
      ),
    },
  });
}
