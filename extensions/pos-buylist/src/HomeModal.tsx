import { render } from "preact";
import { BuylistApp } from "./Screens";

export default async () => {
  render(<Modal />, document.body);
};

function Modal() {
  // Pays the customer in the current sale, when there is one.
  const customerId = shopify.cart.current.value?.customer?.id ?? null;
  return <BuylistApp customerId={customerId} />;
}
