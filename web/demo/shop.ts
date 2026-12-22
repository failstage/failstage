import "./shop.css";

/**
 * A sample shop with a deliberate mix of good and bad failure handling, so
 * that outages have something to find.
 */

interface Product {
	id: number;
	name: string;
	price: number;
}

const view = document.querySelector<HTMLElement>("#view")!;

async function get<T>(path: string): Promise<T> {
	const response = await fetch(`/demo-api${path}`);
	if (!response.ok) {
		throw new Error(`Request failed with ${response.status}`);
	}
	return (await response.json()) as T;
}

/** The account page uses XMLHttpRequest, as older HTTP libraries do. */
function getWithXhr<T>(path: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("GET", `/demo-api${path}`);
		xhr.responseType = "json";
		xhr.timeout = 4000;
		xhr.onload = () =>
			xhr.status === 200 ? resolve(xhr.response as T) : reject(new Error("Bad status"));
		xhr.onerror = () => reject(new Error("Network error"));
		xhr.ontimeout = () => reject(new Error("Timed out"));
		xhr.send();
	});
}

const card = (p: Product) =>
	`<a class="card" href="#/products/${p.id}"><strong>${p.name}</strong><br />$${p.price}</a>`;

// Fragile: one optional service takes the whole page down.
async function home() {
	view.innerHTML = "<p>Loading…</p>";
	const [catalog, picks] = await Promise.all([
		get<{ products: Array<Product> }>("/catalog"),
		get<{ items: Array<Product> }>("/recommendations"),
	]);
	view.innerHTML = `<h1>New this season</h1><div class="grid">${catalog.products.map(card).join("")}</div>
		<h2>Picked for you</h2><div class="grid">${picks.items.map(card).join("")}</div>`;
}

// Resilient: reviews are optional, and the page says so when they're missing.
async function product(id: string) {
	const p = await get<Product>(`/products/${id}`);
	view.innerHTML = `<h1>${p.name}</h1><p>$${p.price}. Built for long days outside, with free returns for 60 days.</p>
		<p><a class="button" href="#/cart">Add to cart</a></p><h2>Reviews</h2><div id="reviews">Loading reviews…</div>`;
	const box = document.querySelector("#reviews")!;
	try {
		const { reviews } = await get<{ reviews: Array<{ text: string }> }>(`/reviews/${id}`);
		box.textContent = reviews[0].text;
	} catch {
		box.innerHTML = `<p class="notice">Reviews are unavailable right now.</p>`;
	}
}

async function cart() {
	const { lines } = await get<{ lines: Array<Product & { quantity: number }> }>("/cart");
	view.innerHTML = `<h1>Your cart</h1>${lines
		.map((l) => `<div class="card">${l.quantity} × ${l.name}, $${l.price}</div>`)
		.join("")}<p><a class="button" href="#/checkout">Check out</a></p>`;
}

// Fragile: the error is swallowed, so the page waits forever.
async function checkout() {
	view.innerHTML = "<h1>Checkout</h1><p>Preparing secure payment…</p>";
	try {
		const { methods } = await get<{ methods: Array<string> }>("/payments/session");
		view.innerHTML = `<h1>Checkout</h1><p>Your order total is $189, including delivery to your saved address.</p>
			<p>Pay with: ${methods.join(" or ")}. You can still change the order for one hour after paying.</p>
			<button id="pay">Pay now</button>`;
		document.querySelector("#pay")!.addEventListener("click", async () => {
			const response = await fetch("/demo-api/orders", { method: "POST" });
			const { order } = (await response.json()) as { order: string };
			view.innerHTML = `<h1>Thank you</h1><p>Order ${order} is confirmed.</p>`;
		});
	} catch {
		// Nothing tells the customer.
	}
}

async function account() {
	try {
		const profile = await getWithXhr<{ name: string; points: number }>("/profile");
		view.innerHTML = `<h1>Hello, ${profile.name}</h1><p>You have ${profile.points} points.</p>`;
	} catch {
		view.innerHTML = `<h1>Your account</h1><p class="notice">We can't load your details right now. Try again in a minute.</p>`;
	}
}

function render(): Promise<void> {
	const [, page = "", id = ""] = location.hash.slice(1).split("/");
	if (page === "products") {
		return product(id);
	}
	if (page === "cart") {
		return cart();
	}
	if (page === "checkout") {
		return checkout();
	}
	if (page === "account") {
		return account();
	}
	return home();
}

if (!location.hash) {
	history.replaceState(null, "", "#/");
}
addEventListener("hashchange", () => void render());
void render();
