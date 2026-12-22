const { z } = require('zod');

const emptyToUndefined = (value) => (value === '' ? undefined : value);

const optionalUrl = z.preprocess(
  emptyToUndefined,
  z.string().trim().url('Must be a valid URL').max(500).optional()
);

const organizationSchema = z.object({
  organizationName: z
    .string()
    .trim()
    .min(2, 'Organization name must be at least 2 characters')
    .max(100, 'Organization name must be 100 characters or fewer'),
  logo: optionalUrl,
  website: optionalUrl,
  description: z
    .string()
    .trim()
    .min(20, 'Description must be at least 20 characters')
    .max(2000, 'Description must be 2000 characters or fewer'),
});

const organizationUpdateSchema = organizationSchema.partial();

const eventBaseSchema = z.object({
  title: z
    .string()
    .trim()
    .min(3, 'Event title must be at least 3 characters')
    .max(120, 'Event title must be 120 characters or fewer'),
  banner: optionalUrl,
  category: z
    .string()
    .trim()
    .min(2, 'Category is required')
    .max(50, 'Category must be 50 characters or fewer'),
  location: z
    .string()
    .trim()
    .min(2, 'Location is required')
    .max(100, 'Location must be 100 characters or fewer'),
  date: z.coerce.date({ message: 'Date must be a valid date' }),
  price: z.coerce
    .number({ message: 'Price must be a number' })
    .min(0, 'Price cannot be negative')
    .max(100000, 'Price cannot exceed 100000'),
  capacity: z.coerce
    .number({ message: 'Capacity must be a number' })
    .int('Capacity must be a whole number')
    .min(0, 'Capacity cannot be negative')
    .max(100000, 'Capacity cannot exceed 100000'),
  description: z
    .string()
    .trim()
    .min(20, 'Description must be at least 20 characters')
    .max(5000, 'Description must be 5000 characters or fewer'),
});

const eventCreateSchema = eventBaseSchema
  .extend({
    capacity: z.coerce
      .number({ message: 'Capacity must be a number' })
      .int('Capacity must be a whole number')
      .min(1, 'Capacity must be at least 1')
      .max(100000, 'Capacity cannot exceed 100000'),
  })
  .superRefine((data, ctx) => {
    if (data.date.getTime() <= Date.now()) {
      ctx.addIssue({
        code: 'custom',
        path: ['date'],
        message: 'Event date must be in the future',
      });
    }
  });

const eventUpdateSchema = eventBaseSchema.partial();

module.exports = {
  organizationSchema,
  organizationUpdateSchema,
  eventCreateSchema,
  eventUpdateSchema,
};
