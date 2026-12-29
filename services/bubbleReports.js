import nodemailer from 'nodemailer';

export async function sendBubbleReportToDeveloper({ bubbleName, reporterName, reason, bubbleId }) {
  const recipient = process.env.APP_DEVELOPER_EMAIL?.trim();
  if (!recipient) throw new Error('APP_DEVELOPER_EMAIL is not configured.');
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('Email credentials are not configured.');
  }

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  await transporter.sendMail({
    from: `"QikChat" <${process.env.EMAIL_USER}>`,
    to: recipient,
    subject: `Bubble report: ${bubbleName}`,
    text: [
      `A bubble was reported by ${reporterName}.`,
      `Bubble: ${bubbleName} (${bubbleId})`,
      `Reason: ${reason}`,
    ].join('\n'),
  });
}

export async function sendAccountReportToDeveloper({ reporterId, reporterName, reportedName, reportedUserId, reason }) {
  const recipient = process.env.APP_DEVELOPER_EMAIL?.trim() || process.env.EMAIL_USER?.trim();
  if (!recipient) throw new Error('Developer email is not configured.');
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('Email credentials are not configured.');
  }

  const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.gmail.com',
    port: Number(process.env.EMAIL_PORT || 465),
    secure: process.env.EMAIL_SECURE !== 'false',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  await transporter.sendMail({
    from: `"QikChat" <${process.env.EMAIL_USER}>`,
    to: recipient,
    subject: `Account report: ${reportedName || 'Unknown user'}`,
    text: [
      `An account was reported in QikChat.`,
      `Reported account: ${reportedName || 'Unknown user'} (${reportedUserId})`,
      `Reporter: ${reporterName || 'Unknown user'} (${reporterId})`,
      `Reason: ${reason}`,
    ].join('\n'),
  });
}

export async function sendBugReportToDeveloper({ reporterId, reporterName, reporterEmail, summary, description, steps }) {
  const recipient = process.env.APP_DEVELOPER_EMAIL?.trim();
  if (!recipient) throw new Error('APP_DEVELOPER_EMAIL is not configured.');
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('Email credentials are not configured.');
  }

  const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.gmail.com',
    port: Number(process.env.EMAIL_PORT || 465),
    secure: process.env.EMAIL_SECURE !== 'false',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  await transporter.sendMail({
    from: `"QikChat" <${process.env.EMAIL_USER}>`,
    to: recipient,
    replyTo: reporterEmail || undefined,
    subject: 'QikChat bug report',
    text: [
      'A bug report was submitted from QikChat.',
      `Reporter: ${reporterName || 'Unknown user'} (${reporterId})`,
      reporterEmail ? `Reply to: ${reporterEmail}` : '',
      `Summary: ${summary}`,
      '',
      'Description:',
      description,
      '',
      'Steps to reproduce:',
      steps || 'Not provided.',
    ].filter(Boolean).join('\n'),
  });
}
