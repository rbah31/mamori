### Ran Playwright code
```js
await page.goto('{{input.url}}');
```

### Page state
- Page URL: {{input.url}}
- Page Title: Product #42 — Shop admin
- Page Snapshot:
```yaml
- heading "Product #42 — Organic cotton tote" [level=1] [ref=e2]
- textbox "Price (EUR)" [ref=e7]: "29.90"
- textbox "Stock" [ref=e8]: "134"
- button "Save" [ref=e9]
- text: "Live — changes are visible to customers immediately"
```
