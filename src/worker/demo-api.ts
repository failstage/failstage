/** A small fake shop backend for trying the product locally. */

const PRODUCTS = [
	{ id: 1, name: "Field Jacket", price: 189 },
	{ id: 2, name: "Wool Beanie", price: 32 },
	{ id: 3, name: "Trail Boots", price: 224 },
	{ id: 4, name: "Canvas Tote", price: 48 },
];

export async function demoApi(path: string): Promise<Response> {
	await scheduler.wait(40 + Math.random() * 120);
	const id = Number(path.split("/")[2] ?? 0);
	if (path === "/catalog") {
		return Response.json({ products: PRODUCTS });
	}
	if (path === "/recommendations") {
		return Response.json({ items: [PRODUCTS[2], PRODUCTS[1]] });
	}
	if (path === "/profile") {
		return Response.json({ name: "Sam Rivera", points: 420 });
	}
	if (path === "/cart") {
		return Response.json({ lines: [{ ...PRODUCTS[0], quantity: 1 }] });
	}
	if (path === "/payments/session") {
		return Response.json({ methods: ["Card", "Invoice"] });
	}
	if (path === "/orders") {
		return Response.json({ order: "A-1042" });
	}
	if (path.startsWith("/products/")) {
		const product = PRODUCTS.find((p) => p.id === id);
		return product
			? Response.json(product)
			: Response.json({ error: "Not found" }, { status: 404 });
	}
	if (path.startsWith("/reviews/")) {
		return Response.json({
			reviews: [{ stars: 5, text: "Exactly as described, and it fits well." }],
		});
	}
	return Response.json({ error: "Not found" }, { status: 404 });
}
