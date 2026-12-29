"use strict";

// Text the main process writes itself and the interface shows as it is: native
// dialogs, and answers that carry their own message. It follows the language
// chosen in the app. Other languages get the English text, as elsewhere in main.
let locale = "en";

const setMainTextLocale = (value) => {
  if (typeof value === "string" && value) locale = value;
};

const mainText = (english, japanese) => (/^ja/i.test(locale) ? japanese : english);

module.exports = { mainText, setMainTextLocale };
