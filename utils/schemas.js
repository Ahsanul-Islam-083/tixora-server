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

const EVENT_SORTS = [
  'date_asc',
  'date_desc',
  'price_asc',
  'price_desc',
  'title_asc',
  'newest',
];

const optionalNumber = (min, max) =>
  z.preprocess(
    emptyToUndefined,
    z.coerce
      .number({ message: 'Must be a number' })
      .min(min, `Must be at least ${min}`)
      .max(max, `Must be at most ${max}`)
      .optional()
  );

const optionalDate = z.preprocess(
  emptyToUndefined,
  z.coerce.date({ message: 'Must be a valid date' }).optional()
);

const eventListQuerySchema = z
  .object({
    search: z.preprocess(
      emptyToUndefined,
      z.string().trim().max(100, 'Search must be 100 characters or fewer').optional()
    ),
    category: z.preprocess(
      emptyToUndefined,
      z.string().trim().max(150, 'Category filter is too long').optional()
    ),
    location: z.preprocess(
      emptyToUndefined,
      z.string().trim().max(100, 'Location must be 100 characters or fewer').optional()
    ),
    minPrice: optionalNumber(0, 100000),
    maxPrice: optionalNumber(0, 100000),
    dateFrom: optionalDate,
    dateTo: optionalDate,
    sort: z.preprocess(emptyToUndefined, z.enum(EVENT_SORTS).default('date_asc')),
    page: z.preprocess(
      emptyToUndefined,
      z.coerce
        .number({ message: 'Page must be a number' })
        .int('Page must be a whole number')
        .min(1, 'Page must be at least 1')
        .default(1)
    ),
    limit: z.preprocess(
      emptyToUndefined,
      z.coerce
        .number({ message: 'Limit must be a number' })
        .int('Limit must be a whole number')
        .min(1, 'Limit must be at least 1')
        .max(24, 'Limit cannot exceed 24')
        .default(8)
    ),
  })
  .superRefine((query, ctx) => {
    if (
      query.minPrice !== undefined &&
      query.maxPrice !== undefined &&
      query.minPrice > query.maxPrice
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['minPrice'],
        message: 'Minimum price cannot be greater than maximum price',
      });
    }
    if (query.dateFrom && query.dateTo && query.dateFrom > query.dateTo) {
      ctx.addIssue({
        code: 'custom',
        path: ['dateFrom'],
        message: 'Start date cannot be after end date',
      });
    }
  });

const featuredQuerySchema = z.object({
  limit: z.preprocess(
    emptyToUndefined,
    z.coerce
      .number({ message: 'Limit must be a number' })
      .int('Limit must be a whole number')
      .min(1, 'Limit must be at least 1')
      .max(12, 'Limit cannot exceed 12')
      .default(6)
  ),
});

const checkoutSchema = z.object({
  eventId: z
    .string()
    .trim()
    .regex(/^[a-f\d]{24}$/i, 'Invalid event id'),
  quantity: z.coerce
    .number({ message: 'Quantity must be a number' })
    .int('Quantity must be a whole number')
    .min(1, 'Quantity must be at least 1')
    .max(10, 'You can book at most 10 tickets per order'),
});

const sessionIdSchema = z.object({
  sessionId: z
    .string()
    .trim()
    .min(5, 'Checkout session id is required')
    .max(255, 'Checkout session id is too long'),
});

const cancelBookingSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .max(300, 'Cancellation reason must be 300 characters or fewer')
      .optional(),
  })
  .default({});

const adminPageField = z.preprocess(
  emptyToUndefined,
  z.coerce
    .number({ message: 'Page must be a number' })
    .int('Page must be a whole number')
    .min(1, 'Page must be at least 1')
    .default(1)
);

const adminLimitField = z.preprocess(
  emptyToUndefined,
  z.coerce
    .number({ message: 'Limit must be a number' })
    .int('Limit must be a whole number')
    .min(1, 'Limit must be at least 1')
    .max(50, 'Limit cannot exceed 50')
    .default(10)
);

const adminSearchField = z.preprocess(
  emptyToUndefined,
  z.string().trim().max(100, 'Search must be 100 characters or fewer').optional()
);

const optionalBooleanQuery = z.preprocess((value) => {
  if (value === '' || value === undefined || value === null) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
}, z.boolean({ message: 'Must be true or false' }).optional());

const adminUsersQuerySchema = z.object({
  search: adminSearchField,
  role: z.preprocess(
    emptyToUndefined,
    z.enum(['attendee', 'organizer', 'admin']).optional()
  ),
  blocked: optionalBooleanQuery,
  sort: z.preprocess(
    emptyToUndefined,
    z.enum(['newest', 'oldest', 'name_asc', 'email_asc']).default('newest')
  ),
  page: adminPageField,
  limit: adminLimitField,
});

const adminEventsQuerySchema = z.object({
  search: adminSearchField,
  status: z.preprocess(
    emptyToUndefined,
    z.enum(['pending', 'approved', 'rejected']).optional()
  ),
  sort: z.preprocess(
    emptyToUndefined,
    z.enum(['newest', 'date_asc', 'date_desc', 'price_asc', 'price_desc']).default('newest')
  ),
  page: adminPageField,
  limit: adminLimitField,
});

const adminPaymentsQuerySchema = z.object({
  search: adminSearchField,
  paymentType: z.preprocess(
    emptyToUndefined,
    z.enum(['ticket', 'premium']).optional()
  ),
  paymentStatus: z.preprocess(
    emptyToUndefined,
    z.enum(['pending', 'paid', 'cancelled', 'failed']).optional()
  ),
  sort: z.preprocess(
    emptyToUndefined,
    z.enum(['newest', 'amount_desc', 'amount_asc']).default('newest')
  ),
  page: adminPageField,
  limit: adminLimitField,
});

const adminBookingsQuerySchema = z.object({
  search: adminSearchField,
  status: z.preprocess(
    emptyToUndefined,
    z.enum(['pending', 'paid', 'completed', 'cancelled']).optional()
  ),
  sort: z.preprocess(
    emptyToUndefined,
    z.enum(['newest', 'oldest', 'amount_desc']).default('newest')
  ),
  page: adminPageField,
  limit: adminLimitField,
});

const updateRoleSchema = z.object({
  role: z.enum(['attendee', 'organizer', 'admin'], {
    message: 'Role must be attendee, organizer, or admin',
  }),
});

const blockUserSchema = z.object({
  blocked: z.boolean({ message: 'blocked must be true or false' }),
});

const rejectEventSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(5, 'Rejection reason must be at least 5 characters')
      .max(500, 'Rejection reason must be 500 characters or fewer')
      .optional(),
  })
  .default({});

module.exports = {
  organizationSchema,
  organizationUpdateSchema,
  eventCreateSchema,
  eventUpdateSchema,
  eventListQuerySchema,
  featuredQuerySchema,
  checkoutSchema,
  sessionIdSchema,
  cancelBookingSchema,
  adminUsersQuerySchema,
  adminEventsQuerySchema,
  adminPaymentsQuerySchema,
  adminBookingsQuerySchema,
  updateRoleSchema,
  blockUserSchema,
  rejectEventSchema,
  EVENT_SORTS,
};
