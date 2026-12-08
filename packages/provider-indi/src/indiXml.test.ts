import { describe, expect, it } from "@effect/vitest";

import {
  createIndiParser,
  encodeGetProperties,
  encodeNewNumberVector,
  encodeNewSwitchVector,
  encodeNewTextVector,
} from "./indiXml.ts";

describe("indiXml", () => {
  it("parses fragmented INDI vectors across arbitrary chunk boundaries", () => {
    const stream = [
      '<?xml version="1.0"?>',
      '<defSwitchVector device="EQMod Mount" name="CONNECTION" state="Ok">',
      '  <defSwitch name="CONNECT">On</defSwitch>',
      '  <defSwitch name="DISCONNECT">Off</defSwitch>',
      "</defSwitchVector>",
      '<setNumberVector device="EQMod Mount" name="EQUATORIAL_EOD_COORD" state="Busy">',
      '  <oneNumber name="RA">5.5</oneNumber>',
      '  <oneNumber name="DEC">-5.4</oneNumber>',
      "</setNumberVector>",
      '<delProperty device="EQMod Mount" name="TEMP"/>',
    ].join("\n");

    const parser = createIndiParser();
    const events = [];
    for (let i = 0; i < stream.length; i += 7) {
      events.push(...parser.push(stream.slice(i, i + 7)));
    }

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      _tag: "Vector",
      isDef: true,
      vector: {
        kind: "Switch",
        device: "EQMod Mount",
        name: "CONNECTION",
        state: "Ok",
        items: [
          { name: "CONNECT", value: "On" },
          { name: "DISCONNECT", value: "Off" },
        ],
      },
    });
    expect(events[1]).toMatchObject({
      _tag: "Vector",
      isDef: false,
      vector: {
        kind: "Number",
        device: "EQMod Mount",
        name: "EQUATORIAL_EOD_COORD",
        state: "Busy",
        items: [
          { name: "RA", value: 5.5 },
          { name: "DEC", value: -5.4 },
        ],
      },
    });
    expect(events[2]).toEqual({
      _tag: "DeleteProperty",
      device: "EQMod Mount",
      name: "TEMP",
    });
  });

  it("decodes XML entities and encodes outbound vectors safely", () => {
    const parser = createIndiParser();
    const events = parser.push(
      '<defTextVector device="A &amp; B" name="FILTER_NAME" state="Ok"><defText name="FILTER_SLOT_NAME_1">Ha &lt;3nm&gt;</defText></defTextVector>',
    );
    expect(events[0]).toMatchObject({
      _tag: "Vector",
      vector: {
        device: "A & B",
        items: [{ name: "FILTER_SLOT_NAME_1", value: "Ha <3nm>" }],
      },
    });

    expect(encodeGetProperties()).toBe('<getProperties version="1.7"/>\n');
    expect(encodeNewSwitchVector("EQMod & Co", "CONNECTION", { CONNECT: "On" })).toContain(
      'device="EQMod &amp; Co"',
    );
    expect(
      encodeNewNumberVector("ZWO CCD", "CCD_EXPOSURE", { CCD_EXPOSURE_VALUE: 5 }),
    ).toContain('<oneNumber name="CCD_EXPOSURE_VALUE">5</oneNumber>');
    expect(encodeNewTextVector("Dev", "PROP", { KEY: 'a"b' })).toContain("a&quot;b");
  });
});
