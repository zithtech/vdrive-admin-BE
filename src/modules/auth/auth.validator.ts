import { Joi } from 'celebrate';

const passwordRegex = /^(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*(),.?":{}|<>]).{5,18}$/;

export const AuthValidation = {
  signInValidation: Joi.object().keys({
    user_name: Joi.string().email().required().messages({
      'string.email': 'Please provide a valid email address.',
      'any.required': 'Email is required.',
    }),
    password: Joi.string().required().min(5).max(18).pattern(passwordRegex).messages({
      'string.pattern.base':
        'Password must contain at least 1 uppercase letter, 1 number, and 1 special character.',
    }),
  }),

  forgotPasswordValidation: Joi.object().keys({
    email: Joi.string().email().required().messages({
      'string.email': 'Please provide a valid email address.',
      'any.required': 'Email is required.',
    }),
  }),

  resetPasswordValidation: Joi.object().keys({
    email: Joi.string().email().required().messages({
      'string.email': 'Please provide a valid email address.',
      'any.required': 'Email is required.',
    }),
    otp: Joi.string().length(6).required().messages({
      'any.required': 'OTP is required',
      'string.length': 'OTP must be exactly 6 digits',
    }),
    newPassword: Joi.string().required().min(5).max(18).pattern(passwordRegex).messages({
      'string.pattern.base':
        'Password must contain at least 1 uppercase letter, 1 number, and 1 special character.',
    }),
  }),

  changePasswordValidation: Joi.object().keys({
    oldPassword: Joi.string().required().messages({
      'any.required': 'Old password is required',
    }),
    newPassword: Joi.string().required().min(5).max(18).pattern(passwordRegex).messages({
      'string.pattern.base':
        'Password must contain at least 1 uppercase letter, 1 number, and 1 special character.',
    }),
  }),

  verifyResetCodeValidation: Joi.object().keys({
    email: Joi.string().email().required(),
    otp: Joi.string().pattern(/^\d{6}$/).required().messages({
      'string.pattern.base': 'The code is 6 digits',
    }),
  }),

  updateProfileValidation: Joi.object()
    .keys({
      name: Joi.string().trim().min(2).max(100).optional().messages({
        'string.min': 'Name must be at least 2 characters.',
      }),
      contact: Joi.string().trim().pattern(/^\+?[\d\s-]{10,16}$/).allow('', null).optional().messages({
        'string.base': 'Contact must be a string.',
        'string.pattern.base': 'Enter a valid phone number (10 digits, optionally with +91).',
      }),
    })
    .min(1),
};
