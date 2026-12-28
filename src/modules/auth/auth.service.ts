import { AuthRepository } from './auth.repository';
import { AdminUserRepository } from '../admin-users/adminUser.repository';
import * as bcrypt from 'bcrypt';
import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken';
import config from '../../config';
import { sendMail } from '../../shared/sendEmail';
import { AdminUser } from '../admin-users/adminUser.model';
import { transformPermissions, NestedPermissions } from '../../utilities/permission.helper';
import { logger } from '../../shared/logger';
import crypto from 'crypto';
import { ResetGuard, MAX_FAILS } from './resetGuard';

export const AuthService = {
  generateResetToken(): string {
    return crypto.randomInt(100000, 1000000).toString();
  },
  hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 10);
  },
  validatePassword(password: string, hashed_password: string): Promise<boolean> {
    return bcrypt.compare(password, hashed_password);
  },
  generateTokens(payload: JwtPayload & { id: string; role: string }) {
    const accessTokenOptions: SignOptions = { expiresIn: config.jwt.expiresIn };
    const refreshTokenOptions: SignOptions = { expiresIn: config.jwt.refreshExpiresIn };

    const accessToken = jwt.sign(payload, config.jwt.secret, accessTokenOptions);
    const refreshToken = jwt.sign(
      { id: payload.id },
      config.jwt.refreshSecret,
      refreshTokenOptions
    );

    return {
      accessToken,
      refreshToken,
    };
  },

  async refreshAccessToken(refreshToken: string): Promise<string> {
    try {
      const decoded = jwt.verify(refreshToken, config.jwt.refreshSecret) as JwtPayload & {
        id: string;
      };

      if (!decoded?.id) {
        throw { statusCode: 401, message: 'Invalid refresh token' };
      }

      // Check if user exists
      const userData = await AuthRepository.getUserDataById(decoded.id);
      if (!userData) {
        throw { statusCode: 401, message: 'User not found' };
      }

      // Generate new access token
      const payload: JwtPayload & { id: string; role: string } = {
        id: userData.id,
        role: userData.role,
      };
      const accessTokenOptions: SignOptions = { expiresIn: config.jwt.expiresIn };
      const newAccessToken = jwt.sign(payload, config.jwt.secret, accessTokenOptions);

      return newAccessToken;
    } catch {
      throw { statusCode: 401, message: 'Invalid or expired refresh token' };
    }
  },

  async signIn(data: {
    user_name: string;
    password: string;
  }): Promise<{ accessToken: string; refreshToken: string }> {
    const userData = await AuthRepository.getUserData({ user_name: data?.user_name });
    if (!userData) {
      throw { statusCode: 401, message: 'Invalid credentials' };
    }
    
    if (userData.email_verified === false) {
      throw { statusCode: 403, message: 'Please verify your email address before logging in' };
    }

    const isPasswordValid = await AuthService.validatePassword(data?.password, userData?.password);
    if (!isPasswordValid) {
      throw { statusCode: 401, message: 'Invalid credentials' };
    }
    const payload: JwtPayload & { id: string; role: string } = {
      id: userData.id,
      role: userData.role,
    };

    const tokens = AuthService.generateTokens(payload);
    return tokens;
  },

  async getMe(userId: string): Promise<any> {
    const userProfile = await AuthRepository.getUserProfileById(userId);
    if (!userProfile) {
      return null;
    }

    let permissions: NestedPermissions = {};
    if (userProfile.role === 'super_admin') {
      const allPermissions = await AuthRepository.getAllSystemPermissions();
      permissions = transformPermissions(allPermissions);
    } else {
      const rawPermissions = await AuthRepository.getUserPermissions(userId);
      permissions = transformPermissions(rawPermissions);
    }

    return {
      id: userProfile.id,
      name: userProfile.name,
      email: userProfile.email,
      contact: userProfile.contact,
      role: userProfile.role,
      role_name: (userProfile as AdminUser & { role_name?: string | null }).role_name ?? null,
      created_at: userProfile.created_at,
      permissions,
    };
  },

  async changePassword(userId: string, oldPassword: string, newPassword: string): Promise<boolean> {
    const user = await AuthRepository.getUserDataById(userId);
    
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }

    const isPasswordValid = await AuthService.validatePassword(oldPassword, user.password);
    if (!isPasswordValid) {
      throw { statusCode: 400, message: 'Your current password is not right' };
    }
    if (oldPassword === newPassword) {
      throw { statusCode: 400, message: 'The new password must be different from the current one' };
    }

    const hashedNewPassword = await AuthService.hashPassword(newPassword);
    await AuthRepository.updatePassword({ userId, new_password: hashedNewPassword });

    return true;
  },

  async verifyEmail(token: string): Promise<boolean> {
    const user = await AdminUserRepository.findByVerificationToken(token);
    if (!user) {
      throw { statusCode: 400, message: 'Invalid or expired verification token' };
    }
    
    await AdminUserRepository.verifyEmail(user.id);
    return true;
  },

  async resendVerificationEmail(email: string): Promise<boolean> {
    const user = await AdminUserRepository.findByEmail(email);
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }
    if (user.email_verified) {
      throw { statusCode: 400, message: 'Email is already verified' };
    }

    const verification_token = crypto.randomBytes(32).toString('hex');
    await AdminUserRepository.updateVerificationToken(user.id, verification_token);

    const frontendUrl = process.env.NODE_ENV === 'production' ? config.prodURL : 'http://localhost:5174';
    const verifyUrl = `${frontendUrl}/verify-email?token=${verification_token}`;
    logger.info(`${frontendUrl} , ${verifyUrl}`);
    
    sendMail({
      to: [user.email],
      subject: 'Verify your Admin Account',
      body: `
        <h2>Welcome to T2Drive Admin</h2>
        <p>Please verify your email address by clicking the link below:</p>
        <a href="${verifyUrl}">Verify Email</a>
      `,
    });

    return true;
  },

  /**
   * Emails a 6-digit reset code (valid 15 minutes). Always succeeds so the response
   * never reveals whether an email is registered. At most one email a minute per account.
   */
  async forgotPassword(email: string): Promise<boolean> {
    const user = await AdminUserRepository.findWithTokensByEmail(email);
    if (!user) return true;
    if (await ResetGuard.recentlySent(user.email)) return true;

    const otp = AuthService.generateResetToken();
    const expiry = new Date(Date.now() + 15 * 60 * 1000);
    await AdminUserRepository.updateResetToken(user.id, otp, expiry);
    await ResetGuard.reset(user.email);

    sendMail({
      to: [user.email],
      subject: `${otp} is your T2Drive admin reset code`,
      body: `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#111827">
          <h2 style="margin:0 0 12px">Reset your T2Drive admin password</h2>
          <p style="margin:0 0 16px">Hi ${user.name || 'there'}, use this code to set a new password:</p>
          <p style="font-size:28px;font-weight:700;letter-spacing:8px;margin:0 0 16px">${otp}</p>
          <p style="margin:0 0 8px;color:#4b5563">It expires in 15 minutes and works once.</p>
          <p style="margin:0;color:#6b7280;font-size:13px">Didn't ask for this? Ignore this email — your password stays the same.</p>
        </div>
      `,
    });

    return true;
  },

  /** Checks a reset code without using it up, counting wrong guesses. */
  async checkResetCode(email: string, otp: string): Promise<AdminUser> {
    const invalid = { statusCode: 400, message: 'That code is not right. Check the latest email and try again.' };
    const user = await AdminUserRepository.findWithTokensByEmail(email);
    if (!user || !user.reset_token) throw invalid;

    if (await ResetGuard.locked(user.email)) {
      throw { statusCode: 429, message: `Too many wrong codes. Request a new code.`, code: 'RESET_LOCKED' };
    }
    if (!user.reset_token_expiry || new Date() > new Date(user.reset_token_expiry)) {
      throw { statusCode: 400, message: 'This code has expired. Request a new one.', code: 'RESET_EXPIRED' };
    }

    const a = Buffer.from(String(user.reset_token));
    const b = Buffer.from(otp.trim());
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      const left = await ResetGuard.fail(user.email);
      if (left === 0) {
        // Void the code so it can't be guessed further.
        await AdminUserRepository.updateResetToken(user.id, crypto.randomBytes(16).toString('hex'), new Date(0));
        throw { statusCode: 429, message: `Too many wrong codes (${MAX_FAILS}). Request a new code.`, code: 'RESET_LOCKED' };
      }
      throw { ...invalid, message: `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.` };
    }
    return user;
  },

  async verifyResetCode(email: string, otp: string): Promise<boolean> {
    await AuthService.checkResetCode(email, otp);
    return true;
  },

  /** Resets the password with an emailed code; returns the admin's id (for the activity log). */
  async resetPassword(email: string, otp: string, newPassword: string): Promise<string> {
    const user = await AuthService.checkResetCode(email, otp);
    if (user.password && (await AuthService.validatePassword(newPassword, user.password))) {
      throw { statusCode: 400, message: 'Choose a password you have not used for this account.' };
    }
    const hashedNewPassword = await AuthService.hashPassword(newPassword);
    await AdminUserRepository.updatePassword(user.id, hashedNewPassword); // also clears the code
    await ResetGuard.reset(user.email);
    return String(user.id);
  },

  async updateProfile(userId: string, data: { name?: string; contact?: string | null }): Promise<boolean> {
    const user = await AuthRepository.getUserDataById(userId);
    
    if (!user) {
      throw { statusCode: 404, message: 'User not found' };
    }

    await AuthRepository.updateProfile(userId, data);
    return true;
  },
};
