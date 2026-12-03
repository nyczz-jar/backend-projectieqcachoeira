const BREVO_EMAIL_URL = 'https://api.brevo.com/v3/smtp/email';
const EMAIL_SUBJECT = 'Verifique seu e-mail — IEQ Cachoeira';
const EMAIL_EXPIRY_HOURS = 24;

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createEmailContent(verificationUrl) {
  const escapedUrl = escapeHtml(verificationUrl);
  return `<!doctype html>
<html lang="pt-BR">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:24px;background:#f5f7f4;font-family:Arial,sans-serif;color:#31443a">
    <main style="max-width:560px;margin:0 auto;padding:32px;background:#fff;border-radius:12px">
      <p style="margin:0 0 12px;color:#36754b;font-size:13px;font-weight:bold;letter-spacing:1px">IEQ CACHOEIRA</p>
      <h1 style="margin:0 0 16px;font-size:24px">Verifique seu e-mail</h1>
      <p style="font-size:15px;line-height:1.6">Obrigado por se cadastrar. Confirme seu endereço de e-mail para ativar sua conta.</p>
      <p style="margin:28px 0">
        <a href="${escapedUrl}" style="display:inline-block;padding:14px 22px;border-radius:7px;background:#36754b;color:#fff;text-decoration:none;font-weight:bold">Verificar e-mail</a>
      </p>
      <p style="font-size:13px;line-height:1.6;color:#68766d">Se o botão não funcionar, copie e cole este link no navegador:</p>
      <p style="font-size:13px;line-height:1.6;word-break:break-all"><a href="${escapedUrl}" style="color:#36754b">${escapedUrl}</a></p>
      <p style="font-size:13px;line-height:1.6;color:#68766d">Este link expira em ${EMAIL_EXPIRY_HOURS} horas. Se você não solicitou este cadastro, ignore esta mensagem.</p>
    </main>
  </body>
</html>`;
}

async function getErrorMessage(response) {
  const responseBody = await response.text();
  if (!responseBody) return 'Resposta sem detalhes.';
  try {
    const body = JSON.parse(responseBody);
    return body.message || body.error || responseBody;
  } catch {
    return responseBody;
  }
}

async function sendVerificationEmail({ email, rawToken, reset = false }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV === 'test') return { sent: false };
    console.warn('[emailService] BREVO_API_KEY não está configurada; e-mail de verificação não enviado.');
    return { sent: false };
  }

  if (process.env.NODE_ENV === 'production' && !process.env.FRONTEND_URL) {
    throw new Error('FRONTEND_URL is required in production.');
  }

  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const verificationUrl = reset
    ? `${frontendUrl}/?resetToken=${encodeURIComponent(rawToken)}`
    : `${frontendUrl}/?verifyToken=${encodeURIComponent(rawToken)}`;
  const payload = {
    sender: {
      name: process.env.EMAIL_FROM_NAME || 'IEQ Cachoeira',
      email: process.env.EMAIL_FROM,
    },
    to: [{ email }],
    subject: EMAIL_SUBJECT,
    htmlContent: createEmailContent(verificationUrl),
  };
  const response = await fetch(BREVO_EMAIL_URL, {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    const message = await getErrorMessage(response);
    throw new Error(`Brevo email API request failed (${response.status}): ${message}`);
  }

  return { sent: true };
}

module.exports = { sendVerificationEmail };
