# signalk-spike-filter

A Signal K plugin that removes false readings ("spikes") from your data.

Sensors sometimes send a single wrong value. The depth jumps from 10 m to 1200 m and back. The wind speed shows 160 kn for one second. This plugin catches these values before Signal K uses them, so your displays, data logs and other plugins only see good data.

It works with any numeric path. You set up rules in a web page that comes with the plugin.

## How a value is checked

Each rule is for one path (or a group of paths with `*`), from one source or from any source.

When a new value arrives, the plugin checks it in this order:

1. **Min and max.** A value below the minimum or above the maximum is always rejected.
2. **First value.** If there is no earlier good value, or the last good value is older than the stale time (default 30 s), the new value is accepted. This also happens when values keep arriving but all of them are rejected. So if a sensor really moves to a new level, it is accepted after the stale time at the latest. Values outside min and max are never accepted.
3. **Check ranges.** You can choose to check values only in some ranges. For example, check depth only from 0 to 10 m and above 50 m. Values between 10 and 50 m are then always accepted. Each range can have its own limits. With no ranges, all values are checked.
4. **Speed of change and distance from median.** A value is suspicious when:
   - it changes faster than the max rate (per second), or
   - it is further than the max deviation from the median of the last 5 good values.

   Angles are handled correctly across ±180°.
5. **Confirmation.** A suspicious value is rejected. But if the same new level comes again several times in a row (default 2), it is accepted as a real change.

### What happens to a rejected value

You choose this for each rule:

| Option | What happens |
|---|---|
| Drop, then null (default) | Nothing is sent. If no good value arrives for some seconds, `null` is sent once, so displays show "no data". |
| Drop | Nothing is sent. Displays keep showing the last good value. |
| Hold | The last good value is sent again. Careful: the data looks fresh even if the sensor is broken. |
| Hold, then null | The last good value is sent again for some seconds, then `null` is sent once. |

For values with several parts (for example roll inside `navigation.attitude`), only the bad part is replaced with its last good value. The other parts are still sent.

### Rejected values stay in your history

Once a rule filters, your data logger only receives the filtered data. So the plugin also sends every rejected value to its own path: `spikeFilter.rejected.<path>` (for example `spikeFilter.rejected.environment.depth.belowKeel`). A logger such as signalk-to-influxdb2 records it like any other path. The chart puts the two together again, so you can still see the unfiltered data and test new rules on old data. This only keeps a few values: the spikes.

This is on by default (option "Record rejected values in history" in each rule). It works in Monitor mode too.

### Rule states

- **Off:** the rule does nothing.
- **Monitor:** the rule only counts what it would reject. It does not change any data. New rules start in this state.
- **Filter:** the rule removes bad values.

Start with Monitor. Look at the chart. When the rule only catches real spikes, switch it to Filter.

## The web page

Open **Spike Filter** in the Signal K Webapps menu. To change anything you must be logged in as admin. Without that, the page is read-only: you see the rules, counters, log and charts, a red banner says so, and nothing can be changed. Without any login this needs Signal K's "Allow Readonly Access" setting.

**Rule list**
- Shows every rule with its state and counters.
- Add a rule from scratch or from a template (depth below keel, speed through water, speed over ground, wind speed and angle, roll, pitch).
- Export and import rules as a JSON file.

**Rule editor**
- Type a path and pick it from the list. You see its current value and all sources that send it.
- Choose the unit you want to work in (for example knots or metres). The plugin converts it.
- Each field has a short help text.
- If the path has alarm zones, they are shown next to the checks. You get a warning if your min or max would stop an alarm from working.

**Chart**
- Shows the data of the path for a time range you choose (like in Grafana). Past data comes from the Signal K history API (for example the signalk-to-influxdb2 plugin). If the range ends at "now", live data is added as it arrives.
- Your rule is tested on this data at once, even before you save it.
- Rejected values are marked: ✕ outside min/max, ▲ too fast, ● too far from median. When there are many, the chart shows only the highest and lowest per few pixels, smaller and lighter, under the data line. Turn off "Rejected marks" to see them only as short red ticks along the bottom.
- If the rule sends the last good value instead, the chart draws that value as a dashed line (until "Send null after" runs out).
- Hold the "show unfiltered" button to see the raw data. For past data this uses the recorded rejected values (see above). For times when a rule filtered but did not record them, the raw data is lost.
- Move the mouse over the chart for details. A table lists all rejected values.

**Suggest thresholds**
Calculates limits from the data in the chart. With check ranges, each range gets its own suggestion.

**Bypass all filtering**
One switch turns off all filtering. A Signal K alarm stays on while it is active, so you don't forget it.

**Alerts**
If a rule rejects too many values from one source in 60 s, it raises the notification `notifications.spikeFilter.<path>.<source>` ("sensor unreliable"). In the source name, characters other than letters, numbers, `_` and `-` become `_` (`can0.115` → `can0_115`). The alert ends after 5 minutes without rejections.

**Rejected values log**
The last 100 rejected values.

Rules are saved in the plugin's data folder (`rules.json`). Saving the plugin's settings page does not delete them.

## REST API

The web page uses this API. You can also use it from scripts, for example to back up your rules. All calls start with `/plugins/signalk-spike-filter/api`. Reading (`GET`, and the live chart calls) is open to every user who may read Signal K data; all changes need an admin login.

| Call | What it does |
|---|---|
| `GET` / `PUT /rules` | Read or replace all rules |
| `GET` / `DELETE /stats` | Read or reset the counters |
| `GET` / `DELETE /log` | Read or clear the rejected values log |
| `GET /export`, `POST /import` | Download or upload rules as JSON |
| `GET` / `PUT /bypass` | Read or change the bypass switch |
| `GET /sources` | All sources of each path in the last 10 minutes |
| `GET /resolve?path=&source=` | Which rule is used for a path |
| `POST /watch`, `GET /trace`, `DELETE /watch/:id` | Live data for the chart |

## Development

```
npm install
npm run ci   # type check, tests, build
```

The chart uses uPlot (MIT license), which is included so the page works without internet.

## License

MIT
