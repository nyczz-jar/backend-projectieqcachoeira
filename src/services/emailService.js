const nodemailer = require('nodemailer');

const EMAIL_SUBJECT = 'Confirme seu cadastro — IEQ Cachoeira';
const EMAIL_EXPIRY_HOURS = 24;

function createEmailContent(confirmationUrl) {
  const escapedUrl = confirmationUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return {
    text: `Confirme seu cadastro na IEQ Cachoeira acessando: ${confirmationUrl}\n\nEste link expira em 24 horas.`,
    html: `<!doctype html>
<html lang="pt-BR">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:24px;background:#f5f7f4;font-family:Arial,sans-serif;color:#31443a">
    <main style="max-width:560px;margin:0 auto;padding:32px;background:#fff;border-radius:12px">
      <p style="margin:0 0 12px;color:#36754b;font-size:13px;font-weight:bold;letter-spacing:1px">IEQ CACHOEIRA</p>
      <h1 style="margin:0 0 16px;font-size:24px">Confirme seu e-mail</h1>
      <p style="font-size:15px;line-height:1.6">Obrigado por se cadastrar. Confirme seu endereço de e-mail para ativar sua conta.</p>
      <p style="margin:28px 0">
        <a href="${escapedUrl}" style="display:inline-block;padding:14px 22px;border-radius:7px;background:#36754b;color:#fff;text-decoration:none;font-weight:bold">Confirmar meu e-mail</a>
      </p>
      <p style="font-size:13px;line-height:1.6;color:#68766d">Este link expira em ${EMAIL_EXPIRY_HOURS} horas. Se você não solicitou este cadastro, ignore esta mensagem.</p>
    </main>
  </body>
</html>`,
  };
}

async function sendVerificationEmail({ email, rawToken }) {
  const { SMTP_HOST, SMTP_USER, SMTP_PASS } = process.env;
  const hasSmtpConfiguration = SMTP_HOST && SMTP_USER && SMTP_PASS;

  if (process.env.NODE_ENV === 'test') return { sent: false };

  if (!hasSmtpConfiguration) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('SMTP configuration is required in production.');
    }
    console.info(JSON.stringify({
      event: 'verification_email_skipped',
      reason: 'smtp_not_configured',
      environment: process.env.NODE_ENV || 'development',
    }));
    return { sent: false };
  }

  if (process.env.NODE_ENV === 'production' && !process.env.FRONTEND_URL) {
    throw new Error('FRONTEND_URL is required in production.');
  }

  const port = Number(process.env.SMTP_PORT) || 587;
  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const confirmationUrl = `${frontendUrl}/?verifyToken=${encodeURIComponent(rawToken)}`;
  const content = createEmailContent(confirmationUrl);
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });

  await transporter.sendMail({
    from: process.env.EMAIL_FROM || SMTP_USER,
    to: email,
    subject: EMAIL_SUBJECT,
    ...content,
  });
  return { sent: true };
}

module.exports = { sendVerificationEmail };
