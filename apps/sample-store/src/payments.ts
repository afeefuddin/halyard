// Card payments through the new provider. Replaces the mocked charge in checkout.
const PROVIDER_URL = process.env.PAYMENTS_URL ?? "https://api.payments-provider.example/v1";

export interface Charge {
  id: string;
  status: "succeeded" | "declined";
  amount: number;
}

export async function chargeCard(userId: string, amount: number, cardToken: string): Promise<Charge> {
  const res = await fetch(`${PROVIDER_URL}/charges`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.PAYMENTS_SECRET_KEY}` },
    body: JSON.stringify({ customer: userId, amount: Math.round(amount * 100), currency: "usd", source: cardToken }),
  });
  if (!res.ok) throw new Error(`payment provider returned ${res.status}`);
  return (await res.json()) as Charge;
}

export async function refundCharge(chargeId: string): Promise<void> {
  await fetch(`${PROVIDER_URL}/refunds`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.PAYMENTS_SECRET_KEY}` },
    body: JSON.stringify({ charge: chargeId }),
  });
}
