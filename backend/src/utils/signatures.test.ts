import { addSignature, signatureFor } from "./signatures";

describe("signatures", () => {
  it("info@ has the latest signature without a second unsubscribe link", () => {
    const sig = signatureFor("info");
    expect(sig).not.toBeNull();
    expect(sig!.html).toContain("trustpilot.com/evaluate/hellocareconsulting.com");
    expect(sig!.html).toContain("UJpBV1VtCmQ");
    expect(sig!.html).not.toContain("subject=Unsubscribe");
    expect(sig!.text).toContain("07508 823495");
  });

  it("adds the signature after the message", () => {
    const out = addSignature("<p>Hi</p>", "Hi", signatureFor("info"));
    expect(out.html.indexOf("<p>Hi</p>")).toBe(0);
    expect(out.html).toContain("sig-tddi.png");
    expect(out.text.startsWith("Hi\n\n--")).toBe(true);
  });

  it("leaves other senders unchanged", () => {
    expect(signatureFor("ken")).toBeNull();
    expect(addSignature("<p>Hi</p>", "Hi", null)).toEqual({ html: "<p>Hi</p>", text: "Hi" });
  });
});
