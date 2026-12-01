/**
 * @author NTKhang
 * ! The source code is written by NTKhang, please don't change the author's name everywhere. Thank you for using
 * ! Official source code: https://github.com/ntkhang03/Goat-Bot-V2
 * ! If you do not download the source code from the above address, you are using an unknown version and at risk of having your account hacked
 *
 * English:
 * ! Please do not change the below code, it is very important for the project.
 * It is my motivation to maintain and develop the project for free.
 * ! If you change it, you will be banned forever
 * Thank you for using
 *
 * Vietnamese:
 * ! Vui lòng không thay đổi mã bên dưới, nó rất quan trọng đối với dự án.
 * Nó là động lực để tôi duy trì và phát triển dự án miễn phí.
 * ! Nếu thay đổi nó, bạn sẽ bị cấm vĩnh viễn
 * Cảm ơn bạn đã sử dụng
 */

const { spawn } = require("child_process");
const path = require("path");
const log = require("./logger/log.js");
const keepAlive = require('./keep-alive.js');

function startProject() {
	const env = { ...process.env };
	if (["production", "development"].includes(env.NODE_ENV)) env.NODE_ENV = "";

	const preload = path.join(__dirname, "file-polyfill.js");
	env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ");

	const child = spawn("node", ["Goat.js"], {
		cwd: __dirname,
		stdio: "inherit",
		shell: true,
		env
	});

		child.on("close", (code, signal) => {
		if (code === 2 || signal || (code !== 0 && code !== null)) {
			log.info("Restarting Project...");
			setTimeout(startProject, 3000);
		}
	});
}

startProject();
