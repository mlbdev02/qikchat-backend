import nodemailer from 'nodemailer'
import '../../../config/env.js'

const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST || 'smtp.gmail.com',
  port: Number(process.env.EMAIL_PORT || 465),
  secure: process.env.EMAIL_SECURE !== 'false', // true for 465; set EMAIL_SECURE=false for STARTTLS (usually 587)
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

export async function sendVerificationCode(email, code) {
  const mailOptions = {
    from: `"QikChat" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: "Your QikChat Verification Code",
    html: `
      <h2>QikChat Email Verification</h2>
      <p>Your verification code is:</p>
      <h1>${code}</h1>
      <p style="font-weight: bold">QikChat will never ask for this code, so don't share it.</p>
    `,
  };
  await transporter.sendMail(mailOptions);
}

export async function sendPasswordResetCode(email, code) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) throw new Error('Email delivery is not configured.')
  await transporter.sendMail({
    from: `"QikChat" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: 'Reset your QikChat password',
    text: `Your QikChat password reset code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
    html: `<h2>Reset your QikChat password</h2><p>Enter this code in the app. It expires in 10 minutes.</p><h1>${code}</h1><p>If you did not request this, you can ignore this email.</p>`,
  })
}
