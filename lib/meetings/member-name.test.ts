import { memberNameFromMetadata, withMemberName } from "./member-name";

describe("memberNameFromMetadata", () => {
  it("prefers the full name, then the others in order", () => {
    expect(memberNameFromMetadata({ full_name: "Sheik Simmons", name: "S" })).toBe("Sheik Simmons");
    expect(memberNameFromMetadata({ name: "Sheik", user_name: "ssim" })).toBe("Sheik");
    expect(memberNameFromMetadata({ user_name: "ssim" })).toBe("ssim");
  });

  it("skips blank and non-string values instead of coercing them", () => {
    expect(memberNameFromMetadata({ full_name: "   ", name: "Sheik" })).toBe("Sheik");
    expect(memberNameFromMetadata({ full_name: { first: "x" }, name: 42 })).toBe("");
  });

  it("collapses stray whitespace and caps the length", () => {
    expect(memberNameFromMetadata({ full_name: "  Sheik \n  Simmons " })).toBe("Sheik Simmons");
    expect(memberNameFromMetadata({ full_name: "x".repeat(200) })).toHaveLength(80);
  });

  it("is empty for anything that is not a metadata object", () => {
    for (const bad of [null, undefined, "name", 5, []]) expect(memberNameFromMetadata(bad)).toBe("");
  });
});

describe("withMemberName", () => {
  it("fills an empty field", () => {
    expect(withMemberName("", "Sheik")).toBe("Sheik");
    expect(withMemberName("  ", "Sheik")).toBe("Sheik");
  });

  it("never replaces what the member has already typed", () => {
    expect(withMemberName("Sam", "Sheik")).toBe("Sam");
  });
});
