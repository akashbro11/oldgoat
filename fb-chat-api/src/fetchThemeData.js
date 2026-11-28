"use strict";

const log = require("npmlog");
const utils = require("../utils");

module.exports = function (funcs, clientApi, context) {

  function fetchThemeData(themeID, callback) {

    let ok, fail;
    const pending = new Promise((resolve, reject) => {
      ok = resolve;
      fail = reject;
    });

    const done = callback || function (err, data) {
      if (err) return fail(err);
      ok(data);
    };

    if (!themeID) {
      done({ error: "Theme ID is a required parameter" });
      return pending;
    }

    const payload = (() => {
      const vars = { id: themeID.toString() };
      return {
        av: context.userID,
        __user: context.userID,
        __a: 1,
        __req: utils.getSignatureID(),
        fb_dtsg: context.fb_dtsg,
        lsd: context.fb_dtsg,
        jazoest: context.ttstamp,
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: "MWPThreadThemeProviderQuery",
        variables: JSON.stringify(vars),
        server_timestamps: true,
        doc_id: "9734829906576883"
      };
    })();

    funcs
      .post(
        "https://www.facebook.com/api/graphql/",
        context.jar,
        payload
      )
      .then(utils.parseAndCheckLogin(context, funcs))
      .then((res) => {
        if (res.errors) throw res.errors;

        const data = res?.data?.messenger_thread_theme;
        if (!data) throw new Error("Theme data could not be located in the response");

        const output = {
          id: data.id,
          name: data.accessibility_label,
          description: data.description,
          colors: data.gradient_colors || [data.fallback_color],
          backgroundImage: data.background_asset?.image?.uri || null
        };

        done(null, output);
      })
      .catch((err) => {
        log.error("themeFetchFailed", err);
        done(err);
      });

    return pending;
  }

  return fetchThemeData;
};
