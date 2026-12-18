# signalk-spike-filter

A Signal K plugin that removes false readings ("spikes") from your data.

Sensors sometimes send a single wrong value. The depth jumps from 10 m to 1200 m and back. The wind speed shows 160 kn for one second. This plugin catches these values before Signal K uses them, so your displays, data logs and other plugins only see good data.

It works with any numeric path. You set up rules in a web page that comes with the plugin.

## How a value is checked

Each rule is for one path (or a group of paths with `*`), from one source or from any source.
Every new value goes through these steps, in this order:

```mermaid
flowchart TD
    A[New value] --> B{1. Inside min / max?}
    B -- No --> R[❌ Rejected]
    B -- Yes --> C{"2. No good value yet, or nothing<br/>accepted for Restart after?"}
    C -- Yes --> OK1[✅ Accepted as a new start]
    C -- No --> D{"3. No max rate or deviation for this value?<br/>(its check range's, else the rule's)"}
    D -- Yes --> OK2[✅ Accepted without checks]
    D -- No --> E{"4. Suspicious?<br/>faster than Max rate, or further<br/>than Max deviation from the median"}
    E -- No --> OK3[✅ Accepted]
    E -- Yes --> F{"5. Same new level Confirm after<br/>times in a row?"}
    F -- Yes --> OK4[✅ Accepted as a real change]
    F -- No --> R
```

1. **Min / max.** Below min or above max: rejected. Always, at every step.
2. **New start.** If there is no good value yet, or no value was accepted for *Restart after* (default 30 s), the value is accepted and becomes the new start.
   Example: you turn on a sensor in the morning. Its first value is not compared with yesterday's last value; it is simply accepted.
   This also happens when every value was rejected for that long, so the filter can never get stuck.
3. **Which limits apply.** Inside a check range, the range's own max rate and deviation are used (an empty field uses the rule's value). Outside all ranges, the rule's values are used. If no max rate or deviation applies to the value, it is accepted without the next check.
   Example: depth with 10 m/s and 20 m for the rule, and a range 0–10 m with tighter 2 m/s and 3 m. To check only inside the ranges, leave the rule's max rate and deviation empty.
4. **Is it suspicious?**
   - If it changed faster than *Max rate* per second since the last good value, the value is suspicious.
   - If it is further than *Max deviation* from the middle (median) of the last 5 good values, the value is suspicious.

   Not suspicious: accepted.
5. **Confirm.** A suspicious value is rejected. If the same new level comes *Confirm after* times in a row (default 2), it is a real change and is accepted.

In short: a value is **accepted** when it is inside min/max and it is a new start, has no max rate or deviation to check, is not suspicious, or is confirmed. Otherwise it is **rejected**. Angles (option *Angle*) are compared across ±180°.

### What happens to a rejected value

You choose this for each rule ("Send instead"):

| Option | What happens |
|---|---|
| Nothing, then "no data" (default) | A rejected value is not sent. If no good value comes for some seconds (*Send null after*), `null` is sent once, so displays show "no data". The next good value is sent normally. |
| Last good value, then "no data" | The last good value is sent again instead, with a new time. After *Send null after* seconds without a good value, `null` is sent once. |
| Nothing | A rejected value is not sent. Displays keep the last value, and its age shows that it is old. |
| Last good value | The last good value is sent again with a new time, until a good value comes or *Restart after* passes. Careful: displays can't see that the sensor has a problem. |

After *Restart after* without a good value, the next value is accepted as a new start (step 2). So *Send null after* must be shorter than *Restart after*, otherwise `null` is never sent; the page warns you about this.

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
- If the path has alarm zones, they are shown next to the checks. You get a warning if your min or max would stop an alarm from working, and a note if they cut off part of an alarm zone.

**Chart**
- Shows the data of the path for a time range you choose (like in Grafana). Past data comes from the Signal K history API (for example the signalk-to-influxdb2 plugin). If the range ends at "now", live data is added as it arrives.
- Your rule is tested on this data at once, even before you save it.
- Rejected values are marked: ✕ outside min/max, ▲ too fast, ● too far from median. When there are many, the chart shows only the highest and lowest per few pixels, smaller and lighter, under the data line. Turn off "Rejected marks" to see them only as short red ticks along the bottom.
- If the rule sends the last good value instead, the chart draws that value as a dashed line (until "Send null after" runs out).
- Turn on "Show unfiltered" to see the raw data. For past data this uses the recorded rejected values (see above). For times when a rule filtered but did not record them, the raw data is lost.
- Move the mouse over the chart for details. A table lists all rejected values.

**Suggest thresholds**
Calculates limits from the data in the chart. With check ranges, each range gets its own suggestion.
Pick a time range that shows normal use: the value at rest, its normal fast changes (for example an engine warming up and then running steady) and only a few spikes. With many spikes the limits come out too loose; with no movement at all, too tight.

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
