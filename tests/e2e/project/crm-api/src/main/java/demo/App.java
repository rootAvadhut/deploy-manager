package demo;

import javax.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.web.servlet.support.SpringBootServletInitializer;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class App extends SpringBootServletInitializer {
    @Value("${app.release}")
    private String release;

    @PostConstruct
    void start() {
        if ("broken".equals(release)) throw new IllegalStateException("This release cannot start");
    }

    @GetMapping("/")
    public String release() {
        return release;
    }

    public static void main(String[] args) {
        SpringApplication.run(App.class, args);
    }
}
