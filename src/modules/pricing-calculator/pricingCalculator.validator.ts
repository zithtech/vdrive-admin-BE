import Joi from 'joi';

export const PricingCalculatorValidator = {
  calculateAllTypes: Joi.object({
    distance_km: Joi.number().min(0).required(),
    duration_min: Joi.number().min(0).required(),
    day: Joi.string()
      .valid('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')
      .required(),
    time: Joi.string()
      .pattern(/^([01]\d|2[0-3]):?([0-5]\d)(:?([0-5]\d))?$/) // HH:MM or HH:MM:SS
      .required(),
    trip_type: Joi.string().valid('one_way', 'round_trip').default('one_way'),
    is_outstation: Joi.boolean().default(false),
    days: Joi.number().integer().min(1).default(1),
    driver_type: Joi.string().valid('normal', 'elite', 'premium').optional(),
    from_area: Joi.string().allow('', null).optional(),
    from_district: Joi.string().required(),
    to_area: Joi.string().allow('', null).optional(),
    to_district: Joi.string().allow('', null).optional(),
    // Time-based pricing: lets the server route the trip itself (optional; app route data is the fallback)
    pickup_lat: Joi.number().min(-90).max(90).optional(),
    pickup_lng: Joi.number().min(-180).max(180).optional(),
    drop_lat: Joi.number().min(-90).max(90).optional(),
    drop_lng: Joi.number().min(-180).max(180).optional(),
  }).and('pickup_lat', 'pickup_lng').and('drop_lat', 'drop_lng'),

  /** Time-based estimate (new shape). Same trip fields, optional driver position for the pickup allowance. */
  estimate: Joi.object({
    distance_km: Joi.number().min(0).optional(),
    duration_min: Joi.number().min(0).optional(),
    trip_type: Joi.string().valid('one_way', 'round_trip').default('one_way'),
    is_outstation: Joi.boolean().default(false),
    days: Joi.number().integer().min(1).default(1),
    pickup_lat: Joi.number().min(-90).max(90).optional(),
    pickup_lng: Joi.number().min(-180).max(180).optional(),
    drop_lat: Joi.number().min(-90).max(90).optional(),
    drop_lng: Joi.number().min(-180).max(180).optional(),
    driver_lat: Joi.number().min(-90).max(90).optional(),
    driver_lng: Joi.number().min(-180).max(180).optional(),
  })
    .and('pickup_lat', 'pickup_lng')
    .and('drop_lat', 'drop_lng')
    .and('driver_lat', 'driver_lng')
    .or('distance_km', 'drop_lat'),

  /** One leg (e.g. driver → pickup), independent of which pricing version is live. */
  route: Joi.object({
    from_lat: Joi.number().min(-90).max(90).required(),
    from_lng: Joi.number().min(-180).max(180).required(),
    to_lat: Joi.number().min(-90).max(90).required(),
    to_lng: Joi.number().min(-180).max(180).required(),
  }),
};
