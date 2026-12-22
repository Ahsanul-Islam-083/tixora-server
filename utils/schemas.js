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

module.exports = {
  organizationSchema,
  organizationUpdateSchema,
};
