/** Emails contain no text that a user chose, so they can't be used for spam. */
interface Message {
	subject: string;
	intro: string;
	button: string;
	link: string;
	note: string;
}

export function canSendEmail(env: Env): boolean {
	return Boolean(env.EMAIL && env.EMAIL_FROM);
}

export async function sendEmail(env: Env, to: string, message: Message): Promise<boolean> {
	if (!env.EMAIL || !env.EMAIL_FROM) {
		return false;
	}
	const { subject, intro, button, link, note } = message;
	try {
		await env.EMAIL.send({
			to,
			from: { email: env.EMAIL_FROM, name: "Failstage" },
			subject,
			text: `${intro}\n\n${button}: ${link}\n\n${note}\n`,
			html: `<div style="font:16px/1.5 system-ui,sans-serif;color:#12283a;max-width:480px">
<p>${intro}</p>
<p><a href="${link}" style="display:inline-block;background:#12283a;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px">${button}</a></p>
<p style="color:#48606f;font-size:14px">${note}</p></div>`,
		});
		return true;
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		// The address is left out, because logs shouldn't hold personal data.
		console.error({ message: "Email failed", code, error: String(error) });
		return false;
	}
}

export function signInEmail(link: string): Message {
	return {
		subject: "Sign in to Failstage",
		intro: "Here is your link to sign in to Failstage.",
		button: "Sign in",
		link,
		note: "It works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email.",
	};
}

export function inviteEmail(link: string): Message {
	return {
		subject: "You're invited to Failstage",
		intro:
			"You're invited to Failstage, which shows what your web app does when the services behind it go down.",
		button: "Accept invitation",
		link,
		note: "The invitation expires in 7 days. If you weren't expecting it, you can ignore this email.",
	};
}
