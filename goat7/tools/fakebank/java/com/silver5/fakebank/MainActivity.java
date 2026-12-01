package com.silver5.fakebank;

import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Banco de prueba para ejercitar el rail stepped del agente contra uiautomator2.
 *
 * Flujo: login (user/pass) -> inicio -> pago (monto/cuenta) -> envio -> codigo 2FA -> comprobante.
 * Todo el estado vive en una sola Activity; cada pantalla reemplaza las vistas de la raiz.
 */
public class MainActivity extends Activity {
    private LinearLayout root;
    private String user = "";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(48, 96, 48, 48);
        setContentView(root);
        showLogin();
    }

    private void clear() {
        root.removeAllViews();
    }

    private EditText field(int id, String hint, boolean password) {
        EditText edit = new EditText(this);
        edit.setId(id);
        edit.setHint(hint);
        edit.setSingleLine(true);
        if (password) {
            edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        }
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = 24;
        root.addView(edit, params);
        return edit;
    }

    private Button button(int id, String text) {
        Button button = new Button(this);
        button.setId(id);
        button.setText(text);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = 24;
        root.addView(button, params);
        return button;
    }

    private TextView label(int id, String text, float size) {
        TextView label = new TextView(this);
        label.setId(id);
        label.setText(text);
        label.setTextSize(size);
        root.addView(label);
        return label;
    }

    private void showLogin() {
        clear();
        label(R.id.title, "FakeBank", 26);
        final EditText userField = field(R.id.user, "Usuario", false);
        final EditText passField = field(R.id.pass, "Clave", true);
        button(R.id.loginBtn, "Entrar").setOnClickListener(v -> {
            if (userField.getText().length() == 0 || passField.getText().length() == 0) {
                return;
            }
            user = userField.getText().toString();
            showHome();
        });
    }

    private void showHome() {
        clear();
        label(R.id.homeTitle, "Inicio", 24);
        label(R.id.homeUser, "Sesion: " + user, 16);
        button(R.id.payBtn, "Pagar").setOnClickListener(v -> showPay());
    }

    private void showPay() {
        clear();
        label(R.id.payTitle, "Pago", 24);
        final EditText amountField = field(R.id.amount, "Monto", false);
        final EditText destField = field(R.id.dest, "Cuenta destino", false);
        button(R.id.sendBtn, "Enviar").setOnClickListener(v -> {
            if (amountField.getText().length() == 0 || destField.getText().length() == 0) {
                return;
            }
            showOtp();
        });
    }

    private void showOtp() {
        clear();
        label(R.id.otpTitle, "Verificacion", 24);
        field(R.id.otp, "Codigo", false);
        button(R.id.otpBtn, "Confirmar").setOnClickListener(v -> showSuccess());
    }

    private void showSuccess() {
        clear();
        label(R.id.okTitle, "Operación exitosa", 24);
        label(R.id.opLabel, "Nro de operación", 16);
        label(R.id.opValue, "OP-12345678", 16);
        button(R.id.doneBtn, "Listo").setOnClickListener(v -> showHome());
    }
}
