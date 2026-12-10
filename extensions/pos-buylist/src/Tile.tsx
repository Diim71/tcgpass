import { render } from "preact";

export default async () => {
  render(<Tile />, document.body);
};

function Tile() {
  return <s-tile heading="Buylist" subheading="Buy cards · price check" onClick={() => shopify.action.presentModal()} />;
}
