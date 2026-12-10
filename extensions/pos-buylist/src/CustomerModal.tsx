import { render } from "preact";
import { BuylistApp } from "./Screens";

export default async () => {
  render(<Modal />, document.body);
};

function Modal() {
  return <BuylistApp customerId={shopify.customer.id} />;
}
